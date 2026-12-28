import type { AtomCommandResult } from "@kcode/client-runtime/state/runtime";
import type { ScopedSuite } from "@kcode/client-runtime/state/suites";
import {
  DEFAULT_SUITE_ATTENTION,
  DEFAULT_SUITE_AUTONOMY,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  SuiteId,
  ThreadId,
  type WikiIndex,
  type WikiPage,
  type WikiRunDetail,
  type WikiRunSummary,
  type WikiSchedule,
} from "@kcode/contracts";
import { RegistryContext } from "@effect/atom-react";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../../test/render";
import { appAtomRegistry } from "../../../rpc/atomRegistry";

const environmentId = EnvironmentId.make("environment-suites");
const suiteId = SuiteId.make("suite-beta");
const ISO = "2026-12-09T00:00:00.000Z";

const state = vi.hoisted(() => ({
  suite: null as unknown,
  index: null as unknown,
  runs: [] as ReadonlyArray<WikiRunSummary>,
  page: null as unknown,
  run: null as unknown,
  navigate: vi.fn(),
  wikiIndex: vi.fn(),
  wikiReadPage: vi.fn(),
  wikiSearch: vi.fn(),
  wikiListRuns: vi.fn(),
  wikiReadRun: vi.fn(),
  wikiSetEnabled: vi.fn(),
  wikiSetSchedule: vi.fn(),
  wikiSynthesize: vi.fn(),
  wikiLint: vi.fn(),
  wikiApplyRun: vi.fn(),
  wikiRejectRun: vi.fn(),
  wikiUndoRun: vi.fn(),
  synthesisModel: null as unknown,
  providers: [] as ReadonlyArray<unknown>,
  canSetSchedule: true,
}));

vi.mock(import("../../../state/suites"), async () => {
  const { Atom } = await import("effect/reactivity");
  const allowed = Atom.make(true);
  const scheduleAtoms = new Map<boolean, ReturnType<typeof Atom.make<boolean>>>();
  const schedulePermission = () => {
    const key = state.canSetSchedule;
    let atom = scheduleAtoms.get(key);
    if (atom === undefined) {
      atom = Atom.make(key);
      scheduleAtoms.set(key, atom);
    }
    return atom;
  };
  const command = () => ({ permissionAtom: () => allowed });
  const scheduleCommand = () => ({ permissionAtom: schedulePermission });
  return {
    useSuite: (() => state.suite) as never,
    useSuiteSnapshotReceived: (() => true) as never,
    useSuiteEnvironmentUnreachable: (() => false) as never,
    suiteCommands: {
      wikiIndex: command(),
      wikiReadPage: command(),
      wikiSearch: command(),
      wikiListRuns: command(),
      wikiReadRun: command(),
      wikiSetEnabled: command(),
      wikiSetSchedule: scheduleCommand(),
      wikiSynthesize: command(),
      wikiLint: command(),
      wikiApplyRun: command(),
      wikiRejectRun: command(),
      wikiUndoRun: command(),
    } as never,
  };
});

vi.mock(import("../../../state/use-atom-command"), async () => {
  const { suiteCommands } = await import("../../../state/suites");
  const byCommand = new Map<unknown, unknown>([
    [suiteCommands.wikiIndex, state.wikiIndex],
    [suiteCommands.wikiReadPage, state.wikiReadPage],
    [suiteCommands.wikiSearch, state.wikiSearch],
    [suiteCommands.wikiListRuns, state.wikiListRuns],
    [suiteCommands.wikiReadRun, state.wikiReadRun],
    [suiteCommands.wikiSetEnabled, state.wikiSetEnabled],
    [suiteCommands.wikiSetSchedule, state.wikiSetSchedule],
    [suiteCommands.wikiSynthesize, state.wikiSynthesize],
    [suiteCommands.wikiLint, state.wikiLint],
    [suiteCommands.wikiApplyRun, state.wikiApplyRun],
    [suiteCommands.wikiRejectRun, state.wikiRejectRun],
    [suiteCommands.wikiUndoRun, state.wikiUndoRun],
  ]);
  return { useAtomCommand: ((command: unknown) => byCommand.get(command)) as never };
});

vi.mock(import("../../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  useEnvironmentSettings: (() => state.synthesisModel) as never,
}));
vi.mock(import("../../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironmentProviders: (() => new Map([["environment-suites", state.providers]])) as never,
}));

vi.mock(import("@tanstack/react-router"), async (original) => {
  const actual = await original();
  return { ...actual, useNavigate: () => state.navigate };
});

vi.mock(import("../SuiteHeader"), () => ({
  SuiteHeader: (({ suite }: { readonly suite: { readonly title: string } }) => (
    <header>
      <span>{suite.title}</span>
    </header>
  )) as never,
}));

vi.mock(import("../../ChatMarkdown"), () => ({
  default: (({
    text,
    onWikiLink,
  }: {
    readonly text: string;
    readonly onWikiLink?: (href: string) => void;
  }) => {
    const href = /\]\((\/suites\/[^)]+)\)/u.exec(text)?.[1];
    return (
      <div data-testid="wiki-markdown">
        {text}
        {href === undefined || onWikiLink === undefined ? null : (
          <a
            href={href}
            data-testid="wiki-body-link"
            onClick={(event) => {
              event.preventDefault();
              onWikiLink(href);
            }}
          >
            body link
          </a>
        )}
      </div>
    );
  }) as never,
}));

import { SuiteWikiView } from "./SuiteWikiView";
import { WikiView } from "../../knowledge/wiki/WikiView";
import type { WikiSource } from "../../knowledge/wiki/wikiSource";
import { projectWikiCitationTarget } from "../../knowledge/wiki/wikiRoutes";
import { toastManager } from "../../ui/toast";

const STANDING_ORDERS = {
  pageId: "standing-orders",
  slug: "standing-orders",
  title: "Standing orders",
  category: "overview",
  summary: "Every owner decision, verbatim.",
  revision: 0,
  updatedAt: ISO,
  sourceCount: 1,
  generated: true,
};

const BETA = {
  pageId: "page-beta",
  slug: "beta-plan",
  title: "Beta plan",
  category: "decisions",
  summary: "The plan for the beta.",
  revision: 3,
  updatedAt: ISO,
  sourceCount: 2,
  generated: false,
};

const OPS = {
  pageId: "page-ops",
  slug: "ops",
  title: "Ops",
  category: "open",
  summary: "Open operations work.",
  revision: 1,
  updatedAt: ISO,
  sourceCount: 1,
  generated: false,
};

const CITATION = {
  marker: "s1",
  claimId: "claim-1",
  sourceKind: "memory" as const,
  sourceRef: "workspace",
  sourceVersion: "v1",
  sourceOrigin: "owner" as const,
  sourceAt: ISO,
  unit: null,
  quote: "The real quote",
  text: "Decision",
  quoteState: "valid" as const,
};

const INDEX: WikiIndex = {
  enabled: true,
  indexMarkdown:
    "# Index\n\n- [[standing-orders|Standing orders]]: Every owner decision.\n- [[beta-plan|Beta plan]]: The plan.",
  logMarkdown: "",
  pages: [BETA, STANDING_ORDERS, OPS],
  categories: ["overview", "decisions", "runbooks", "open"],
  pendingClaims: 0,
  openConflicts: 0,
  compiledThrough: ISO,
  callsToday: 2,
  callCap: 24,
  activeRunId: null,
};

const PAGE: WikiPage = {
  ...BETA,
  body: "See [[ops]] first. Decision [^s1]. Gone [[missing-page|Gone]].",
  compiledThrough: ISO,
  updatedBy: "run-1",
  citations: [CITATION],
  linksTo: ["ops"],
  linkedFrom: [],
};

const RUNS: ReadonlyArray<WikiRunSummary> = [
  {
    runId: "run-1",
    kind: "ingest",
    trigger: "user",
    state: "planned",
    localDate: "2026-12-09",
    calls: 3,
    createdAt: ISO,
    appliedAt: null,
    summary: "2 sources, 1 page planned",
    undoesRunId: null,
  },
];

const RUN_DETAIL: WikiRunDetail = {
  run: RUNS[0]!,
  pages: [
    {
      slug: "beta-plan",
      title: "Beta plan",
      category: "decisions",
      pageId: "page-beta",
      isNew: false,
      baseRevision: 3,
      beforeBody: "Old line\nShared line",
      afterBody: "New line\nShared line",
      summary: "The plan for the beta.",
      citations: [CITATION],
      outcome: "pending",
      problems: [],
    },
  ],
  dropped: [{ quote: "Dropped quote", reason: "quote_not_found" }],
  findings: [{ kind: "owner_conflict", slug: "beta-plan", detail: "An owner claim was kept." }],
  pendingClaims: 2,
  pendingUnits: 1,
};

const APPLIED_DETAIL: WikiRunDetail = {
  ...RUN_DETAIL,
  run: { ...RUN_DETAIL.run, state: "applied", appliedAt: ISO },
  pages: [{ ...RUN_DETAIL.pages[0]!, outcome: "applied" }],
};

const UNDONE_DETAIL: WikiRunDetail = {
  ...RUN_DETAIL,
  run: {
    ...RUN_DETAIL.run,
    state: "undone",
    appliedAt: ISO,
    summary: "2 sources, 1 pages planned, 1 claims waiting",
    counts: {
      sources: 2,
      pagesPlanned: 0,
      pagesApplied: 0,
      pagesRejected: 0,
      pagesRestored: 1,
      claimsWaiting: 0,
    },
  },
  pages: [{ ...RUN_DETAIL.pages[0]!, outcome: "undone" }],
};

const HELD_DETAIL: WikiRunDetail = {
  ...RUN_DETAIL,
  run: {
    ...RUN_DETAIL.run,
    trigger: "daily",
    state: "planned",
    autoApplied: true,
    counts: {
      sources: 2,
      pagesPlanned: 2,
      pagesApplied: 1,
      pagesRejected: 0,
      pagesRestored: 0,
      claimsWaiting: 0,
      pagesHeld: 1,
    },
  },
  pages: [
    { ...RUN_DETAIL.pages[0]!, outcome: "applied" },
    {
      ...RUN_DETAIL.pages[0]!,
      slug: "ops",
      title: "Ops",
      category: "open",
      pageId: "page-ops",
      isNew: false,
      baseRevision: 1,
      beforeBody: "Open ops",
      afterBody: "Updated ops",
      outcome: "pending",
      heldReason: "owner",
    },
  ],
  pendingUnits: 0,
};

function makeSuite(
  options: { readonly schedule?: WikiSchedule; readonly autoApply?: boolean } = {},
): ScopedSuite {
  return {
    id: suiteId,
    title: "Ship the beta",
    slug: "ship-the-beta",
    goal: "Ship the Suites beta",
    instructions: "",
    color: "blue",
    icon: null,
    coordinatorThreadId: ThreadId.make("suite-coordinator"),
    createdAt: ISO,
    archivedAt: null,
    members: [],
    artifacts: [],
    memoryCount: 1,
    memoryStamp: "1",
    commitments: [],
    autonomy: DEFAULT_SUITE_AUTONOMY,
    authority: "conservative",
    attention: DEFAULT_SUITE_ATTENTION,
    activity: [],
    needsYou: [],
    environmentId,
    wiki: {
      enabled: true,
      schedule: options.schedule ?? "off",
      ...(options.autoApply === undefined ? {} : { autoApply: options.autoApply }),
      pageCount: 2,
      lastRunAt: ISO,
      lastRunState: "planned",
      stamp: "stamp-1",
    },
  };
}

function reset(
  options: {
    readonly enabled?: boolean;
    readonly activeRunId?: string | null;
    readonly synthesisModel?: unknown;
    readonly schedule?: WikiSchedule;
    readonly autoApply?: boolean;
    readonly canSetSchedule?: boolean;
    readonly runs?: ReadonlyArray<WikiRunSummary>;
  } = {},
) {
  vi.clearAllMocks();
  state.canSetSchedule = options.canSetSchedule ?? true;
  state.synthesisModel = options.synthesisModel ?? { mode: "chat" };
  state.providers = [
    {
      instanceId: ProviderInstanceId.make("opencode"),
      driver: "opencode",
      displayName: "OpenCode",
      enabled: true,
      models: [
        {
          slug: "opencode-go/muse-ember-1.1-free",
          name: "Muse Ember 1.1 Free",
          shortName: "Muse Ember",
          isCustom: false,
        },
      ],
    },
  ];
  state.suite = makeSuite(options);
  state.index = {
    ...INDEX,
    enabled: options.enabled ?? true,
    activeRunId: options.activeRunId ?? null,
  };
  state.runs = options.runs ?? RUNS;
  state.page = PAGE;
  state.run = RUN_DETAIL;
  state.wikiIndex.mockResolvedValue(AsyncResult.success(state.index));
  state.wikiListRuns.mockResolvedValue(AsyncResult.success({ runs: state.runs }));
  state.wikiReadPage.mockResolvedValue(AsyncResult.success(state.page));
  state.wikiReadRun.mockResolvedValue(AsyncResult.success(state.run));
  state.wikiSearch.mockResolvedValue(AsyncResult.success({ hits: [] }));
  state.wikiSetEnabled.mockResolvedValue(AsyncResult.success({ enabled: true }));
  state.wikiSetSchedule.mockResolvedValue(AsyncResult.success({ schedule: "off" }));
  state.wikiSynthesize.mockResolvedValue(AsyncResult.success({ runId: "run-1" }));
  state.wikiLint.mockResolvedValue(AsyncResult.success({ runId: "lint-1", findings: [] }));
  state.wikiApplyRun.mockResolvedValue(AsyncResult.success(RUN_DETAIL));
  state.wikiRejectRun.mockResolvedValue(AsyncResult.success(RUN_DETAIL));
  state.wikiUndoRun.mockResolvedValue(AsyncResult.success({ runId: "undo-1" }));
}

async function mount(
  options: {
    readonly enabled?: boolean;
    readonly activeRunId?: string | null;
    readonly applied?: boolean;
    readonly undone?: boolean;
    readonly synthesisModel?: unknown;
    readonly schedule?: WikiSchedule;
    readonly autoApply?: boolean;
    readonly canSetSchedule?: boolean;
    readonly runs?: ReadonlyArray<WikiRunSummary>;
    readonly runDetail?: WikiRunDetail;
  } = {},
  view: { readonly slug: string | null; readonly runId: string | null } = {
    slug: null,
    runId: null,
  },
) {
  reset(options);
  if (options.applied === true) {
    state.run = APPLIED_DETAIL;
    state.wikiReadRun.mockResolvedValue(AsyncResult.success(APPLIED_DETAIL));
  }
  if (options.undone === true) {
    state.run = UNDONE_DETAIL;
    state.wikiReadRun.mockResolvedValue(AsyncResult.success(UNDONE_DETAIL));
  }
  if (options.runDetail !== undefined) {
    state.run = options.runDetail;
    state.wikiReadRun.mockResolvedValue(AsyncResult.success(options.runDetail));
  }
  return render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <SuiteWikiView
        environmentId={environmentId}
        suiteId={suiteId}
        slug={view.slug}
        runId={view.runId}
      />
    </RegistryContext.Provider>,
    { router: `/suites/${environmentId}/${suiteId}/wiki` },
  );
}

it("turns the wiki on from the empty state", async () => {
  await using screen = await mount({ enabled: false });

  await expect.element(screen.getByRole("button", { name: "Turn on wiki" })).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Turn on wiki" }));

  expect(state.wikiSetEnabled).toHaveBeenCalledWith({
    environmentId,
    input: { suiteId, enabled: true },
  });
});

it("lists categories and pages with standing orders pinned first", async () => {
  await using screen = await mount();

  await expect.element(screen.getByText("Every owner decision, verbatim.")).toBeVisible();
  await expect.element(screen.getByText("The plan for the beta.")).toBeVisible();
  expect(screen.container.textContent).toContain("Decisions");
  const pages = [...screen.container.querySelectorAll("[data-wiki-page]")];
  expect(pages[0]?.getAttribute("data-wiki-page")).toBe("standing-orders");
  expect(pages.map((page) => page.getAttribute("data-wiki-page"))).toContain("beta-plan");
  expect(pages.map((page) => page.getAttribute("data-wiki-page"))).toContain("ops");
});

it("opens a wikilink in the page body inside the app", async () => {
  await using screen = await mount({}, { slug: "beta-plan", runId: null });

  await expect.element(screen.getByTestId("wiki-body-link")).toBeVisible();
  await userEvent.click(screen.getByTestId("wiki-body-link"));

  expect(state.navigate).toHaveBeenCalledWith({
    to: "/suites/$environmentId/$suiteId/wiki/$slug",
    params: { environmentId, suiteId, slug: "ops" },
  });
});

it("renders citation chips and the source row with its owner badge", async () => {
  await using screen = await mount({}, { slug: "beta-plan", runId: null });

  await expect.element(screen.getByText("The real quote")).toBeVisible();
  const row = screen.container.querySelector<HTMLElement>('[data-wiki-citation="s1"]')!;
  expect(row.id).toBe("cite-s1");
  expect(row.textContent).toContain("workspace");
  expect(row.querySelector("[data-wiki-owner]")?.textContent).toBe("Owner");
  const body = screen.getByTestId("wiki-markdown").element().textContent ?? "";
  expect(body).toContain("[1](#cite-s1)");
  expect(body).toContain("_Gone_");
});

it("shows a Kanban card citation with its card key", async () => {
  reset();
  const kanbanCitation = {
    ...CITATION,
    marker: "s2",
    claimId: "claim-kanban",
    sourceKind: "kanban" as const,
    sourceRef: "PK-001",
    sourceOrigin: "member" as const,
    quote: "Done card quote",
    text: "Kanban fact",
  };
  const kanbanPage: WikiPage = {
    ...PAGE,
    body: "Done fact [^s2].",
    citations: [kanbanCitation],
    linksTo: [],
  };
  state.page = kanbanPage;
  state.wikiReadPage.mockResolvedValue(AsyncResult.success(kanbanPage));
  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <SuiteWikiView
        environmentId={environmentId}
        suiteId={suiteId}
        slug="beta-plan"
        runId={null}
      />
    </RegistryContext.Provider>,
    { router: `/suites/${environmentId}/${suiteId}/wiki` },
  );

  await expect.element(screen.getByText("Done card quote")).toBeVisible();
  const row = screen.container.querySelector<HTMLElement>('[data-wiki-citation="s2"]')!;
  expect(row.textContent).toContain("Kanban card");
  expect(row.textContent).toContain("PK-001");
  await userEvent.click(screen.getByRole("button", { name: "PK-001" }));
  expect(state.navigate).toHaveBeenCalledWith({
    to: "/suites/$environmentId/$suiteId/kanban",
    params: { environmentId, suiteId },
    search: { card: "PK-001" },
  });
});

it("shows the run diff and applies or rejects one page", async () => {
  await using screen = await mount({}, { slug: null, runId: "run-1" });

  await expect.element(screen.getByText("New line")).toBeVisible();
  expect(screen.container.querySelector('[data-wiki-diff="add"]')?.textContent).toBe("New line");
  expect(screen.container.querySelector('[data-wiki-diff="remove"]')?.textContent).toBe("Old line");

  await userEvent.click(screen.getByRole("button", { name: "Approve" }));
  expect(state.wikiApplyRun).toHaveBeenCalledWith({
    environmentId,
    input: { suiteId, runId: "run-1", slugs: ["beta-plan"] },
  });

  await userEvent.click(screen.getByRole("button", { name: "Reject" }));
  expect(state.wikiRejectRun).toHaveBeenCalledWith({
    environmentId,
    input: { suiteId, runId: "run-1", slugs: ["beta-plan"] },
  });
});

it("shows the neutral waiting line for a user run instead of the daily limit", async () => {
  await using screen = await mount({}, { slug: null, runId: "run-1" });

  await expect
    .element(
      screen.getByText("1 source sections are still waiting and will be retried on the next run."),
    )
    .toBeVisible();
  expect(screen.container.textContent).not.toContain("daily limit");
});

it("undoes an applied run", async () => {
  await using screen = await mount({ applied: true }, { slug: null, runId: "run-1" });

  await expect.element(screen.getByRole("button", { name: "Undo this run" })).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Undo this run" }));

  expect(state.wikiUndoRun).toHaveBeenCalledWith({
    environmentId,
    input: { suiteId, runId: "run-1" },
  });
});

it("toggles a Suite wiki's Apply automatically and reflects the refreshed schedule", async () => {
  const rerenderView = () => (
    <RegistryContext.Provider value={appAtomRegistry}>
      <SuiteWikiView environmentId={environmentId} suiteId={suiteId} slug={null} runId={null} />
    </RegistryContext.Provider>
  );
  await using screen = await mount({ schedule: "daily", autoApply: false });
  state.wikiSetSchedule.mockImplementation(
    async (request: {
      readonly input: { readonly schedule?: WikiSchedule; readonly autoApply?: boolean };
    }) => {
      const current = state.suite as ScopedSuite;
      const schedule = request.input.schedule ?? current.wiki?.schedule ?? "off";
      const autoApply = request.input.autoApply ?? current.wiki?.autoApply ?? false;
      state.suite = {
        ...current,
        wiki: {
          ...current.wiki!,
          schedule,
          autoApply,
        },
      };
      return AsyncResult.success({ schedule, autoApply });
    },
  );

  const toggle = screen.getByRole("switch", { name: "Apply automatically" });
  await expect.element(toggle).toBeEnabled();
  await expect.element(toggle).not.toBeChecked();

  await userEvent.click(toggle);
  expect(state.wikiSetSchedule).toHaveBeenCalledWith({
    environmentId,
    input: { suiteId, schedule: "daily", autoApply: true },
  });
  await screen.rerender(rerenderView());
  await expect.element(screen.getByRole("switch", { name: "Apply automatically" })).toBeChecked();

  await userEvent.click(screen.getByRole("switch", { name: "Apply automatically" }));
  expect(state.wikiSetSchedule).toHaveBeenLastCalledWith({
    environmentId,
    input: { suiteId, schedule: "daily", autoApply: false },
  });
  await screen.rerender(rerenderView());
  await expect
    .element(screen.getByRole("switch", { name: "Apply automatically" }))
    .not.toBeChecked();
});

it("keeps Apply automatically enabled while Compile daily is off", async () => {
  await using screen = await mount({ schedule: "off", autoApply: false });

  await expect.element(screen.getByRole("switch", { name: "Apply automatically" })).toBeEnabled();
});

it("turning Compile daily on does not send Apply automatically", async () => {
  await using screen = await mount({ schedule: "off", autoApply: false });

  await userEvent.click(screen.getByRole("switch", { name: "Compile daily" }));
  expect(state.wikiSetSchedule).toHaveBeenCalledWith({
    environmentId,
    input: { suiteId, schedule: "daily" },
  });
  const request = state.wikiSetSchedule.mock.calls[0]?.[0] as
    | { readonly input?: Record<string, unknown> }
    | undefined;
  expect(request?.input).not.toHaveProperty("autoApply");
});

it("gates the Apply automatically switch by the schedule permission", async () => {
  await using screen = await mount({
    schedule: "daily",
    autoApply: false,
    canSetSchedule: false,
  });

  await expect.element(screen.getByRole("switch", { name: "Apply automatically" })).toBeDisabled();
});

it("shows auto-applied and held badges only on runs that carry them", async () => {
  const autoRun: WikiRunSummary = {
    runId: "run-auto",
    kind: "ingest",
    trigger: "daily",
    state: "planned",
    localDate: "2026-12-09",
    calls: 2,
    createdAt: ISO,
    appliedAt: ISO,
    summary: null,
    undoesRunId: null,
    autoApplied: true,
    counts: {
      sources: 2,
      pagesPlanned: 2,
      pagesApplied: 1,
      pagesRejected: 0,
      pagesRestored: 0,
      claimsWaiting: 0,
      pagesHeld: 1,
    },
  };
  await using screen = await mount({ runs: [autoRun, RUNS[0]!] });

  await expect.element(screen.getByText("Auto-applied")).toBeVisible();
  await expect.element(screen.getByText("1 held for review")).toBeVisible();
  const text = screen.container.textContent ?? "";
  expect(text.split("Auto-applied").length - 1).toBe(1);
  expect(text.split("1 held for review").length - 1).toBe(1);
});

it("shows a held page notice and undo for a planned auto run", async () => {
  await using screen = await mount({ runDetail: HELD_DETAIL }, { slug: null, runId: "run-1" });

  await expect.element(screen.getByText("Auto-applied")).toBeVisible();
  await expect.element(screen.getByText("1 held for review")).toBeVisible();
  await expect.element(screen.getByText("Held for review")).toBeVisible();
  await expect
    .element(
      screen.getByText(
        "This change could override one of your decisions, so it was not applied automatically.",
      ),
    )
    .toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Approve" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Reject" })).toBeVisible();
  const undo = screen.getByRole("button", { name: "Undo this run" });
  await expect.element(undo).toBeVisible();
  await userEvent.click(undo);
  expect(state.wikiUndoRun).toHaveBeenCalledWith({
    environmentId,
    input: { suiteId, runId: "run-1" },
  });
});

it("shows the undone held reason on a pending page", async () => {
  const detail: WikiRunDetail = {
    ...HELD_DETAIL,
    pages: HELD_DETAIL.pages.map((page) =>
      page.outcome === "pending" ? { ...page, heldReason: "undone" } : page,
    ),
  };
  await using screen = await mount({ runDetail: detail }, { slug: null, runId: "run-1" });

  await expect
    .element(
      screen.getByText(
        "This change brings back one you undid or rejected, so it was not applied automatically.",
      ),
    )
    .toBeVisible();
});

it("shows the waiting held reason on a pending page", async () => {
  const detail: WikiRunDetail = {
    ...HELD_DETAIL,
    pages: HELD_DETAIL.pages.map((page) =>
      page.outcome === "pending" ? { ...page, heldReason: "waiting" } : page,
    ),
  };
  await using screen = await mount({ runDetail: detail }, { slug: null, runId: "run-1" });

  await expect
    .element(
      screen.getByText(
        "An earlier run already left this change for your review, so it was not applied automatically.",
      ),
    )
    .toBeVisible();
});

it("shows both applied and planned pages for a planned auto run in the activity list", async () => {
  const plannedRun: WikiRunSummary = {
    runId: "run-planned-auto",
    kind: "ingest",
    trigger: "daily",
    state: "planned",
    localDate: "2026-12-09",
    calls: 2,
    createdAt: ISO,
    appliedAt: ISO,
    summary: null,
    undoesRunId: null,
    counts: {
      sources: 2,
      pagesPlanned: 1,
      pagesApplied: 3,
      pagesRejected: 0,
      pagesRestored: 1,
      claimsWaiting: 0,
      pagesHeld: 1,
    },
  };
  await using screen = await mount({ runs: [plannedRun] });

  await expect
    .element(screen.getByText("2 sources, 3 pages updated, 1 page restored, 1 page planned"))
    .toBeVisible();
});

it("shows the Undone badge and a singular restored summary for an undone run", async () => {
  await using screen = await mount({ undone: true }, { slug: null, runId: "run-1" });

  await expect.element(screen.getByText("New line")).toBeVisible();
  expect(screen.container.textContent).toContain("Undone");
  expect(screen.container.textContent).toContain("2 sources, 1 page restored");
  expect(screen.container.textContent).not.toContain("claims waiting");
});

it("disables the build while a run is active", async () => {
  await using screen = await mount({ activeRunId: "run-active" });

  await expect.element(screen.getByRole("button", { name: "Synthesizing…" })).toBeDisabled();
});

it("starts a build from the toolbar", async () => {
  await using screen = await mount();

  await userEvent.click(screen.getByRole("button", { name: "Synthesize now" }));
  expect(state.wikiSynthesize).toHaveBeenCalledWith({
    environmentId,
    input: { suiteId },
  });
});

it("shows the Suite chat model in the toolbar by default, with a link to wiki settings", async () => {
  await using screen = await mount();

  await expect.element(screen.getByTestId("suite-wiki-model")).toHaveTextContent("Suite chat");
  const link = screen.getByRole("link", {
    name: "Wiki model: Suite chat. Open Wiki settings",
  });
  await expect.element(link).toBeVisible();
  expect(link.element().getAttribute("href")).toBe("/settings/wiki");
});

it("shows the custom wiki model in the toolbar", async () => {
  await using screen = await mount({
    synthesisModel: {
      mode: "custom",
      modelSelection: {
        instanceId: ProviderInstanceId.make("opencode"),
        model: "opencode-go/muse-ember-1.1-free",
      },
    },
  });

  await expect.element(screen.getByTestId("suite-wiki-model")).toHaveTextContent("Muse Ember");
  const link = screen.getByRole("link", {
    name: "Wiki model: Muse Ember. Open Wiki settings",
  });
  expect(link.element().getAttribute("href")).toBe("/settings/wiki");
});

const projectId = ProjectId.make("project-wiki");

const ARTIFACT_CITATION = {
  ...CITATION,
  marker: "s2",
  claimId: "claim-artifact",
  sourceKind: "artifact" as const,
  sourceRef: "plan.md",
  sourceOrigin: "member" as const,
  unit: "Goals",
  quote: "Ship the beta.",
  text: "Plan",
};

const PROJECT_PAGE: WikiPage = {
  ...BETA,
  body: "Decision [^s1] [^s2].",
  compiledThrough: ISO,
  updatedBy: "run-1",
  citations: [CITATION, ARTIFACT_CITATION],
  linksTo: [],
  linkedFrom: [],
};

function makeProjectSource(commands: {
  readonly index: () => Promise<AtomCommandResult<WikiIndex, unknown>>;
  readonly readPage?: (slug: string) => Promise<AtomCommandResult<WikiPage, unknown>>;
  readonly setEnabled?: (
    enabled: boolean,
  ) => Promise<AtomCommandResult<{ readonly enabled: boolean }, unknown>>;
  readonly setSchedule?: (
    schedule: "off" | "daily" | undefined,
    autoApply?: boolean,
  ) => Promise<
    AtomCommandResult<{ readonly schedule: "off" | "daily"; readonly autoApply?: boolean }, unknown>
  >;
  readonly synthesize?: () => Promise<AtomCommandResult<{ readonly runId: string }, unknown>>;
  readonly applyRun?: (
    runId: string,
    slugs?: ReadonlyArray<string>,
  ) => Promise<AtomCommandResult<WikiRunDetail, unknown>>;
  readonly schedule?: WikiSchedule;
  readonly autoApply?: boolean;
  readonly getSchedule?: () => WikiSchedule;
  readonly canSetSchedule?: boolean;
  readonly failureStyle?: "toast" | "inline";
}): WikiSource {
  return {
    environmentId,
    scopeKey: `${environmentId}:${projectId}`,
    refreshKey: 1,
    schedule: commands.getSchedule?.() ?? commands.schedule ?? "off",
    autoApply: commands.autoApply ?? false,
    commands: {
      index: commands.index,
      readPage: commands.readPage ?? (async () => AsyncResult.success(PROJECT_PAGE)),
      search: async () => AsyncResult.success({ hits: [] }),
      listRuns: async () => AsyncResult.success({ runs: RUNS }),
      readRun: async () => AsyncResult.success(RUN_DETAIL),
      setEnabled: commands.setEnabled ?? (async () => AsyncResult.success({ enabled: true })),
      setSchedule:
        commands.setSchedule ?? (async () => AsyncResult.success({ schedule: "off" as const })),
      synthesize: commands.synthesize ?? (async () => AsyncResult.success({ runId: "run-1" })),
      lint: async () => AsyncResult.success({ runId: "lint-1", findings: [] }),
      applyRun: commands.applyRun ?? (async () => AsyncResult.success(RUN_DETAIL)),
      rejectRun: async () => AsyncResult.success(RUN_DETAIL),
      undoRun: async () => AsyncResult.success({ runId: "undo-1" }),
    },
    canSetEnabled: true,
    canSetSchedule: commands.canSetSchedule ?? true,
    canSynthesize: true,
    canLint: true,
    canApplyRun: true,
    canRejectRun: true,
    canUndoRun: true,
    failureStyle: commands.failureStyle ?? "inline",
    sourceKinds: ["memory", "artifact"],
    basePath: `/projects/${environmentId}/${projectId}/knowledge/wiki`,
    copy: {
      emptyTitle: "This project has no wiki yet",
      emptyDescription:
        "KCode compiles a cited wiki from this project's memory and Artifacts, using the model of the project's newest thread unless a wiki model is pinned in Settings → Wiki; nothing changes until you review it.",
      loadErrorTitle: "I couldn't load this project's wiki.",
      enableAction: "Turn on the wiki",
      defaultModelLabel: "Newest thread",
    },
    lastRunState: undefined,
    openPage: (slug) => {
      state.navigate({
        to: "/projects/$environmentId/$projectId/knowledge/wiki/$slug",
        params: { environmentId, projectId, slug },
      });
    },
    openIndex: () => {
      state.navigate({
        to: "/projects/$environmentId/$projectId/knowledge/wiki",
        params: { environmentId, projectId },
      });
    },
    openRun: (runId, slug) => {
      state.navigate(
        slug === null
          ? {
              to: "/projects/$environmentId/$projectId/knowledge/wiki",
              params: { environmentId, projectId },
              search: { run: runId },
            }
          : {
              to: "/projects/$environmentId/$projectId/knowledge/wiki/$slug",
              params: { environmentId, projectId, slug },
              search: { run: runId },
            },
      );
    },
    closeRun: (slug) => {
      state.navigate(
        slug === null
          ? {
              to: "/projects/$environmentId/$projectId/knowledge/wiki",
              params: { environmentId, projectId },
              search: {},
            }
          : {
              to: "/projects/$environmentId/$projectId/knowledge/wiki/$slug",
              params: { environmentId, projectId, slug },
              search: {},
            },
      );
    },
    citationTarget: (citation) => {
      const target = projectWikiCitationTarget(citation);
      if (target === null) return null;
      if (target.kind === "memory") {
        return () => {
          state.navigate({
            to: "/projects/$environmentId/$projectId/knowledge/memory",
            params: { environmentId, projectId },
          });
        };
      }
      return () => {
        state.navigate({
          to: "/projects/$environmentId/$projectId/knowledge/artifacts",
          params: { environmentId, projectId },
          search: { artifact: target.name },
        });
      };
    },
  };
}

function mountProjectWiki(
  source: WikiSource,
  view: { readonly slug: string | null; readonly runId: string | null } = {
    slug: null,
    runId: null,
  },
) {
  return render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <WikiView source={source} slug={view.slug} runId={view.runId} embedded />
    </RegistryContext.Provider>,
    { router: `/projects/${environmentId}/${projectId}/knowledge/wiki` },
  );
}

it("shows the project off state and turns its wiki on", async () => {
  reset();
  const setEnabled = vi.fn(async (_enabled: boolean) => AsyncResult.success({ enabled: true }));
  const source = makeProjectSource({
    index: async () => AsyncResult.success({ ...INDEX, enabled: false }),
    setEnabled,
  });
  await using screen = await mountProjectWiki(source);

  await expect.element(screen.getByRole("button", { name: "Turn on the wiki" })).toBeVisible();
  expect(screen.container.textContent).toContain("newest thread");
  expect(screen.container.textContent).toContain("Settings → Wiki");
  await userEvent.click(screen.getByRole("button", { name: "Turn on the wiki" }));
  expect(setEnabled).toHaveBeenCalledWith(true);
});

it("opens a project wiki page and routes memory and artifact citations", async () => {
  reset();
  const source = makeProjectSource({ index: async () => AsyncResult.success(INDEX) });
  await using screen = await mountProjectWiki(source);

  await userEvent.click(screen.getByRole("button", { name: /Beta plan/u }));
  expect(state.navigate).toHaveBeenCalledWith({
    to: "/projects/$environmentId/$projectId/knowledge/wiki/$slug",
    params: { environmentId, projectId, slug: "beta-plan" },
  });

  await screen.rerender(
    <RegistryContext.Provider value={appAtomRegistry}>
      <WikiView source={source} slug="beta-plan" runId={null} embedded />
    </RegistryContext.Provider>,
  );
  await userEvent.click(screen.getByRole("button", { name: "workspace" }));
  expect(state.navigate).toHaveBeenCalledWith({
    to: "/projects/$environmentId/$projectId/knowledge/memory",
    params: { environmentId, projectId },
  });
  await userEvent.click(screen.getByRole("button", { name: "plan.md · Goals" }));
  expect(state.navigate).toHaveBeenCalledWith({
    to: "/projects/$environmentId/$projectId/knowledge/artifacts",
    params: { environmentId, projectId },
    search: { artifact: "plan.md" },
  });
});

it("compiles and applies a project run, and shows a server model error with settings link", async () => {
  reset();
  const synthesize = vi.fn(async () => AsyncResult.success({ runId: "run-1" }));
  const applyRun = vi.fn(async (_runId: string, _slugs?: ReadonlyArray<string>) =>
    AsyncResult.success(RUN_DETAIL),
  );
  const source = makeProjectSource({
    index: async () => AsyncResult.success(INDEX),
    synthesize,
    applyRun,
  });
  await using screen = await mountProjectWiki(source, { slug: null, runId: "run-1" });

  await userEvent.click(screen.getByRole("button", { name: "Synthesize now" }));
  expect(synthesize).toHaveBeenCalledOnce();
  await expect.element(screen.getByText("New line")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Approve" }));
  expect(applyRun).toHaveBeenCalledWith("run-1", ["beta-plan"]);

  synthesize.mockResolvedValueOnce(
    AsyncResult.failure(
      Cause.fail(
        new Error(
          "This project has no thread with a model yet, so the wiki cannot run. Pick a wiki model in Settings → Wiki.",
        ),
      ),
    ) as never,
  );
  await userEvent.click(screen.getByRole("button", { name: "Synthesize now" }));
  await expect
    .element(
      screen.getByText(
        "This project has no thread with a model yet, so the wiki cannot run. Pick a wiki model in Settings → Wiki.",
      ),
    )
    .toBeVisible();
  const settings = screen.getByRole("link", { name: "Open Wiki settings" });
  await expect.element(settings).toBeVisible();
  expect(settings.element().getAttribute("href")).toBe("/settings/wiki");
});

it("toggles a project wiki's Compile daily and reflects the refreshed schedule", async () => {
  reset();
  let schedule: WikiSchedule = "daily";
  const setSchedule = vi.fn(async (next: WikiSchedule | undefined) => {
    schedule = next ?? schedule;
    return AsyncResult.success({ schedule });
  });
  const source = makeProjectSource({
    index: async () => AsyncResult.success({ ...INDEX, schedule }),
    setSchedule,
    getSchedule: () => schedule,
  });
  await using screen = await mountProjectWiki(source);

  await expect.element(screen.getByRole("switch", { name: "Compile daily" })).toBeChecked();
  await userEvent.click(screen.getByRole("switch", { name: "Compile daily" }));
  expect(setSchedule).toHaveBeenCalledWith("off");
  await screen.rerender(
    <RegistryContext.Provider value={appAtomRegistry}>
      <WikiView
        source={makeProjectSource({
          index: async () => AsyncResult.success({ ...INDEX, schedule }),
          setSchedule,
          getSchedule: () => schedule,
        })}
        slug={null}
        runId={null}
        embedded
      />
    </RegistryContext.Provider>,
  );
  await expect.element(screen.getByRole("switch", { name: "Compile daily" })).not.toBeChecked();

  await userEvent.click(screen.getByRole("switch", { name: "Compile daily" }));
  expect(setSchedule).toHaveBeenLastCalledWith("daily");
  await screen.rerender(
    <RegistryContext.Provider value={appAtomRegistry}>
      <WikiView
        source={makeProjectSource({
          index: async () => AsyncResult.success({ ...INDEX, schedule }),
          setSchedule,
          getSchedule: () => schedule,
        })}
        slug={null}
        runId={null}
        embedded
      />
    </RegistryContext.Provider>,
  );
  await expect.element(screen.getByRole("switch", { name: "Compile daily" })).toBeChecked();
});

it("toggles a project wiki's Apply automatically and reflects the stored flag after reload", async () => {
  reset();
  let schedule: WikiSchedule = "daily";
  let autoApply = false;
  const setSchedule = vi.fn(async (next: WikiSchedule | undefined, nextAutoApply?: boolean) => {
    schedule = next ?? schedule;
    autoApply = nextAutoApply ?? autoApply;
    return AsyncResult.success({ schedule, autoApply });
  });
  const source = () =>
    makeProjectSource({
      index: async () => AsyncResult.success({ ...INDEX, schedule, autoApply }),
      setSchedule,
      getSchedule: () => schedule,
      autoApply,
    });
  await using screen = await mountProjectWiki(source());

  await expect.element(screen.getByRole("switch", { name: "Apply automatically" })).toBeEnabled();
  await expect
    .element(screen.getByRole("switch", { name: "Apply automatically" }))
    .not.toBeChecked();

  await userEvent.click(screen.getByRole("switch", { name: "Apply automatically" }));
  expect(setSchedule).toHaveBeenCalledWith("daily", true);
  await screen.rerender(
    <RegistryContext.Provider value={appAtomRegistry}>
      <WikiView source={source()} slug={null} runId={null} embedded />
    </RegistryContext.Provider>,
  );
  await expect.element(screen.getByRole("switch", { name: "Apply automatically" })).toBeChecked();

  await userEvent.click(screen.getByRole("switch", { name: "Apply automatically" }));
  expect(setSchedule).toHaveBeenLastCalledWith("daily", false);
  await screen.rerender(
    <RegistryContext.Provider value={appAtomRegistry}>
      <WikiView source={source()} slug={null} runId={null} embedded />
    </RegistryContext.Provider>,
  );
  await expect
    .element(screen.getByRole("switch", { name: "Apply automatically" }))
    .not.toBeChecked();
});

it("gates the Compile daily switch by the schedule permission", async () => {
  reset();
  const source = makeProjectSource({
    index: async () => AsyncResult.success({ ...INDEX, schedule: "off" }),
    canSetSchedule: false,
  });
  await using screen = await mountProjectWiki(source);

  await expect.element(screen.getByRole("switch", { name: "Compile daily" })).toBeDisabled();
});

it("clears wiki search hits when the source scope changes", async () => {
  reset();
  const base = makeProjectSource({ index: async () => AsyncResult.success(INDEX) });
  const sourceWith = (scopeKey: string, title: string): WikiSource => ({
    ...base,
    scopeKey,
    commands: {
      ...base.commands,
      search: async () =>
        AsyncResult.success({
          hits: [{ slug: "beta-plan", title, snippet: `Snippet ${title}` }],
        }),
    },
  });
  const view = (source: WikiSource) => (
    <RegistryContext.Provider value={appAtomRegistry}>
      <WikiView source={source} slug={null} runId={null} embedded />
    </RegistryContext.Provider>
  );
  await using screen = await mountProjectWiki(
    sourceWith(`${environmentId}:${projectId}:a`, "Hit from A"),
  );
  await userEvent.type(screen.getByRole("textbox", { name: "Search the wiki" }), "plan");
  await expect.element(screen.getByText("Hit from A")).toBeVisible();

  await screen.rerender(view(sourceWith(`${environmentId}:${projectId}:b`, "Hit from B")));
  await expect.element(screen.getByText("Hit from A")).not.toBeInTheDocument();
  await expect.element(screen.getByRole("textbox", { name: "Search the wiki" })).toHaveValue("");
});

it("shows a Suite wiki failure as a toast instead of an inline banner", async () => {
  await using screen = await mount();
  using toast = vi.spyOn(toastManager, "add").mockReturnValue("test");
  state.wikiSynthesize.mockResolvedValueOnce(
    AsyncResult.failure(Cause.fail(new Error("This Suite has no model yet."))) as never,
  );

  await userEvent.click(screen.getByRole("button", { name: "Synthesize now" }));
  await vi.waitFor(() =>
    expect(toast).toHaveBeenCalledWith({
      type: "error",
      title: "Couldn't start building the wiki.",
      description: "This Suite has no model yet.",
    }),
  );
  expect(screen.container.querySelector('[role="alert"]')).toBeNull();
});
