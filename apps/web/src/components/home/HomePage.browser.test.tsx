import { EnvironmentId } from "@kcode/contracts";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import stylesheet from "~/index.css?inline";
import { useMaestroStore } from "~/maestroStore";
import { render } from "../../../test/render";

const environmentId = EnvironmentId.make("environment-home");
const ISO = "2026-12-09T09:00:00.000Z";

const state = vi.hoisted(() => ({
  threads: [] as ReadonlyArray<unknown>,
  projects: [] as ReadonlyArray<unknown>,
  suites: [] as ReadonlyArray<unknown>,
  wikiIndex: vi.fn(),
  navigate: vi.fn(),
}));

vi.mock(import("../../state/entities"), () => ({
  useQuietThreadShells: (() => state.threads) as never,
  useProjects: (() => state.projects) as never,
}));

vi.mock(import("../../state/suites"), async () => {
  const { Atom } = await import("effect/reactivity");
  const allowed = Atom.make(true);
  return {
    useSuites: (() => state.suites) as never,
    suiteCommands: {
      wikiIndex: { permissionAtom: () => allowed },
    } as never,
  };
});

vi.mock(import("../../state/use-atom-command"), async () => {
  const { suiteCommands } = await import("../../state/suites");
  return {
    useAtomCommand: ((command: unknown) =>
      command === suiteCommands.wikiIndex ? state.wikiIndex : vi.fn()) as never,
  };
});

vi.mock(import("../maestro/MaestroPanel"), () => ({
  MaestroPanel: (({ presentation }: { readonly presentation?: string }) => (
    <div
      data-maestro-panel=""
      data-testid="maestro-panel"
      data-presentation={presentation ?? "floating"}
    >
      Maestro panel
    </div>
  )) as never,
}));

vi.mock(import("../maestro/useMaestroEnvironment"), () => ({
  useMaestroEnvironment: (() => ({
    environmentId,
    environmentOptions: [{ environmentId, label: "This machine" }],
    setActiveEnvironmentId: vi.fn(),
  })) as never,
}));

vi.mock(import("../Sidebar.logic"), () => ({
  resolveThreadStatusPill: (({
    thread,
  }: {
    readonly thread: { readonly runtime?: { readonly status?: string } | null };
  }) =>
    thread.runtime?.status === "running"
      ? { label: "Working", colorClass: "text-sky-600", dotClass: "bg-sky-500", pulse: true }
      : null) as never,
  resolveThreadLastVisitedAt: ((server: string | null | undefined, local: string | undefined) =>
    server ?? local) as never,
}));

vi.mock(import("@tanstack/react-router"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useNavigate: () => state.navigate,
    useRouter: () => ({ navigate: state.navigate }),
  } as never;
});

import { HomePage } from "./HomePage";

const threadShell = (overrides: Record<string, unknown>) => ({
  environmentId,
  projectId: "project-1",
  archivedAt: null,
  latestUserMessageAt: null,
  latestRun: null,
  runtime: null,
  lastVisitedAt: null,
  settledOverride: null,
  settledAt: null,
  unsettledAt: null,
  pendingBackgroundTasks: [],
  updatedAt: ISO,
  ...overrides,
});

it("shows Maestro, recent threads, and wiki groups on Home", async () => {
  state.threads = [
    threadShell({ id: "thread-1", title: "Fix login redirect" }),
    threadShell({
      id: "thread-2",
      title: "Write release notes",
      updatedAt: "2026-12-08T09:00:00.000Z",
      runtime: { status: "running" },
    }),
  ];
  state.projects = [{ environmentId, id: "project-1", title: "Web app", archivedAt: null }];
  state.suites = [
    {
      id: "suite-alpha",
      environmentId,
      title: "Alpha Suite",
      color: "blue",
      icon: null,
      archivedAt: null,
      members: [{ environmentId, threadId: "thread-1", addedAt: ISO, settled: false }],
      wiki: { enabled: true, pageCount: 8, lastRunAt: null, lastRunState: null, stamp: "stamp-a" },
    },
    {
      id: "suite-beta",
      environmentId,
      title: "Beta Suite",
      color: "blue",
      icon: null,
      archivedAt: null,
      members: [],
      wiki: { enabled: true, pageCount: 0, lastRunAt: null, lastRunState: null, stamp: "stamp-b" },
    },
  ];
  state.wikiIndex.mockImplementation(async () =>
    AsyncResult.success({
      enabled: true,
      indexMarkdown: "",
      logMarkdown: "",
      pages: [
        {
          pageId: "page-beta",
          slug: "beta-plan",
          title: "Beta plan",
          category: "decisions",
          summary: "The plan for the beta.",
          revision: 3,
          updatedAt: ISO,
          sourceCount: 2,
          generated: false,
        },
        {
          pageId: "page-ops",
          slug: "ops-brief",
          title: "Ops brief",
          category: "open",
          summary: "Open operations work.",
          revision: 1,
          updatedAt: "2026-12-01T09:00:00.000Z",
          sourceCount: 1,
          generated: false,
        },
      ],
      categories: ["decisions", "open"],
      pendingClaims: 2,
      openConflicts: 0,
      compiledThrough: null,
      callsToday: 0,
      callCap: 24,
      activeRunId: null,
    }),
  );

  await using screen = await render(<HomePage />);

  await expect
    .element(screen.getByRole("heading", { name: /Good (morning|afternoon|evening)/u }))
    .toBeVisible();
  await expect.element(screen.getByTestId("maestro-panel")).toBeVisible();
  expect(
    screen.container.querySelector("[data-maestro-panel]")?.getAttribute("data-presentation"),
  ).toBe("embedded");
  expect(useMaestroStore.getState().homeEmbedded).toBe(true);

  const suiteThread = screen.getByRole("link", { name: /Fix login redirect/u });
  await expect.element(suiteThread).toBeVisible();
  expect(suiteThread.element().textContent).toContain("Alpha Suite");

  const projectThread = screen.getByRole("link", { name: /Write release notes/u });
  await expect.element(projectThread).toBeVisible();
  expect(projectThread.element().textContent).toContain("Web app");

  const pageCard = screen.getByRole("link", { name: /Beta plan/u });
  await expect.element(pageCard).toBeVisible();
  expect(pageCard.element().textContent).toContain("The plan for the beta.");
  await expect.element(screen.getByText("2 to review")).toBeVisible();

  await expect.element(screen.getByText("No pages yet")).toBeVisible();
  const betaLinks = screen.container.querySelectorAll('a[href*="suite-beta"]');
  expect(betaLinks.length).toBeGreaterThan(0);
  expect([...betaLinks].some((link) => link.textContent?.includes("Open Wiki"))).toBe(true);

  expect(state.wikiIndex).toHaveBeenCalledTimes(1);
  expect(stylesheet.length).toBeGreaterThan(0);
});
