import { RegistryProvider } from "@effect/atom-react";
import {
  DEFAULT_SUITE_ATTENTION,
  DEFAULT_SUITE_AUTONOMY,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  SuiteId,
  ThreadId,
  type WikiServerSettings,
} from "@kcode/contracts";
import { DEFAULT_UNIFIED_SETTINGS } from "@kcode/contracts/settings";
import { AsyncResult } from "effect/reactivity";
import type { EnvironmentProject } from "@kcode/client-runtime/state/shell";
import type { ScopedSuite } from "@kcode/client-runtime/state/suites";
import type { ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { WikiSettingsPanel } from "./WikiSettingsPanel";

const environmentId = EnvironmentId.make("env-a");
const opencodeInstanceId = ProviderInstanceId.make("opencode");
const opencodeModel = "opencode-go/muse-ember-1.1-free";

const state = vi.hoisted(() => ({
  settings: null as typeof DEFAULT_UNIFIED_SETTINGS | null,
  update: vi.fn(),
  wikiSetEnabled: vi.fn(),
  wikiSetSchedule: vi.fn(),
  suiteWikiIndex: vi.fn(),
  projectWikiIndex: vi.fn(),
  projectWikiSetEnabled: vi.fn(),
  projectWikiSetSchedule: vi.fn(),
  canWriteSettings: true,
  canWriteWiki: true,
  canSetWikiSchedule: true,
  providersByEnvironment: new Map(),
  environments: [] as ReadonlyArray<unknown>,
  suites: [] as ReadonlyArray<ScopedSuite>,
  projects: [] as ReadonlyArray<EnvironmentProject>,
}));

vi.mock(import("../../state/suites"), async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    useSuites: () => state.suites,
    suiteCommands: {
      wikiIndex: { permissionAtom: () => Atom.make(state.canWriteWiki) },
      wikiSetEnabled: { permissionAtom: () => Atom.make(state.canWriteWiki) },
      wikiSetSchedule: { permissionAtom: () => Atom.make(state.canSetWikiSchedule) },
    },
  } as never;
});
vi.mock(import("../../state/projectKnowledge"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const command = () => ({ permissionAtom: () => Atom.make(state.canWriteWiki) });
  return {
    ...actual,
    projectKnowledgeCommands: {
      wikiIndex: command(),
      wikiSetEnabled: command(),
      wikiSetSchedule: { permissionAtom: () => Atom.make(state.canSetWikiSchedule) },
    },
  } as never;
});
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProjects: () => state.projects,
}));
vi.mock(import("../../state/use-atom-command"), async () => {
  const { suiteCommands } = await import("../../state/suites");
  const { projectKnowledgeCommands } = await import("../../state/projectKnowledge");
  const byCommand = new Map<unknown, unknown>([
    [suiteCommands.wikiIndex, state.suiteWikiIndex],
    [suiteCommands.wikiSetEnabled, state.wikiSetEnabled],
    [suiteCommands.wikiSetSchedule, state.wikiSetSchedule],
    [projectKnowledgeCommands.wikiIndex, state.projectWikiIndex],
    [projectKnowledgeCommands.wikiSetEnabled, state.projectWikiSetEnabled],
    [projectKnowledgeCommands.wikiSetSchedule, state.projectWikiSetSchedule],
  ]);
  return { useAtomCommand: ((command: unknown) => byCommand.get(command)) as never };
});
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironmentProviders: (() => state.providersByEnvironment) as never,
  useEnvironments: (() => ({ environments: state.environments })) as never,
}));
vi.mock(import("./SettingsScopeContext"), async (original) => ({
  ...(await original()),
  useSettingsScope: (() => {
    const target = { environmentId, projectId: null, settings: state.settings };
    return {
      scope: { kind: "environment", environmentId, environmentIds: [environmentId] },
      target,
      targets: [target],
      connectedEnvironments: [],
      environments: [],
      singleEnvironment: true,
      deviceOnly: false,
    };
  }) as never,
}));
vi.mock(import("./useScopedSettings"), async (original) => ({
  ...(await original()),
  useScopedSettings: (() => state.settings) as never,
  useScopedSettingsMixed: () => false,
  useScopedSettingsWriteAllowed: () => state.canWriteSettings,
  useUpdateScopedSettings: () => state.update,
}));
vi.mock(import("./settingsLayout"), async (original) => ({
  ...(await original()),
  SettingsPageContainer: (({ children }: { children: ReactNode }) => children) as never,
  SettingsRow: ({
    title,
    description,
    status,
    resetAction,
    control,
    children,
  }: {
    title: ReactNode;
    description?: ReactNode;
    status?: ReactNode;
    resetAction?: ReactNode;
    control?: ReactNode;
    children?: ReactNode;
  }) => (
    <div>
      <h3>{title}</h3>
      {description}
      {status ? <p>{status}</p> : null}
      {resetAction}
      {control}
      {children}
    </div>
  ),
  SettingResetButton: (({ ariaLabel, onClick }: { ariaLabel: string; onClick: () => void }) => (
    <button type="button" aria-label={ariaLabel} onClick={onClick}>
      {ariaLabel}
    </button>
  )) as never,
}));
vi.mock("../chat/ProviderModelPicker", () => ({
  ProviderModelPicker: ({
    triggerAriaLabel,
    triggerLabel,
    disabled,
    instanceEntries,
    modelOptionsByInstance,
    onInstanceModelChange,
  }: {
    triggerAriaLabel: string;
    triggerLabel?: string;
    disabled?: boolean;
    instanceEntries: ReadonlyArray<{
      instanceId: string;
      models: ReadonlyArray<{ slug: string }>;
    }>;
    modelOptionsByInstance: ReadonlyMap<string, ReadonlyArray<{ slug: string }>>;
    onInstanceModelChange: (instanceId: never, model: string) => void;
  }) => (
    <button
      type="button"
      aria-label={triggerAriaLabel}
      disabled={disabled}
      onClick={() => {
        const entry = instanceEntries.find((candidate) => candidate.instanceId === "opencode");
        const model =
          entry === undefined
            ? opencodeModel
            : (modelOptionsByInstance.get(entry.instanceId)?.[0]?.slug ??
              entry.models[0]?.slug ??
              opencodeModel);
        onInstanceModelChange(entry?.instanceId as never, model);
      }}
    >
      {triggerLabel ?? triggerAriaLabel}
    </button>
  ),
}));

function provider(enabled: boolean) {
  return {
    instanceId: opencodeInstanceId,
    driver: "opencode",
    displayName: "OpenCode",
    enabled,
    installed: true,
    status: enabled ? "ready" : "unavailable",
    availability: enabled ? "available" : "unavailable",
    models: [
      { slug: opencodeModel, name: "Muse Ember 1.1 Free", isCustom: false, isDefault: true },
    ],
    auth: { status: "authenticated" },
  } as never;
}

function suite(overrides: Partial<ScopedSuite>): ScopedSuite {
  return {
    environmentId,
    id: SuiteId.make("suite-1"),
    title: "Active suite",
    slug: "active-suite",
    goal: "Ship the thing",
    instructions: "",
    color: "blue",
    icon: null,
    coordinatorThreadId: ThreadId.make("thread-1"),
    createdAt: "2026-01-01T00:00:00.000Z",
    archivedAt: null,
    members: [],
    artifacts: [],
    memoryCount: 0,
    commitments: [],
    autonomy: DEFAULT_SUITE_AUTONOMY,
    authority: "conservative",
    attention: DEFAULT_SUITE_ATTENTION,
    activity: [],
    needsYou: [],
    wiki: {
      enabled: false,
      pageCount: 3,
      lastRunAt: null,
      lastRunState: null,
      stamp: "stamp-1",
    },
    ...overrides,
  };
}

function wikiSettings(overrides: Partial<WikiServerSettings> = {}): WikiServerSettings {
  return { ...DEFAULT_UNIFIED_SETTINGS.wiki, ...overrides };
}

function setup(options: { wiki?: Partial<WikiServerSettings>; providerEnabled?: boolean } = {}) {
  state.settings = { ...DEFAULT_UNIFIED_SETTINGS, wiki: wikiSettings(options.wiki) };
  state.canWriteSettings = true;
  state.canWriteWiki = true;
  state.canSetWikiSchedule = true;
  state.providersByEnvironment = new Map([
    [environmentId, [provider(options.providerEnabled ?? true)]],
  ]);
  state.environments = [
    { environmentId, label: "Test machine", serverConfig: { settings: state.settings } },
  ];
  state.suites = [suite({})];
  state.projects = [];
  state.update.mockReset();
  state.wikiSetEnabled.mockReset();
  state.wikiSetEnabled.mockResolvedValue({ _tag: "Success", value: {} });
  state.wikiSetSchedule.mockReset();
  state.wikiSetSchedule.mockResolvedValue({ _tag: "Success", value: { schedule: "off" } });
  state.suiteWikiIndex.mockReset();
  state.projectWikiIndex.mockReset();
  state.projectWikiSetEnabled.mockReset();
  state.projectWikiSetEnabled.mockResolvedValue({ _tag: "Success", value: { enabled: true } });
  state.projectWikiSetSchedule.mockReset();
  state.projectWikiSetSchedule.mockResolvedValue({
    _tag: "Success",
    value: { schedule: "off" },
  });
}

const panel = () => (
  <RegistryProvider>
    <WikiSettingsPanel />
  </RegistryProvider>
);

const patches = () => state.update.mock.calls.map(([patch]) => patch);

it("renders the wiki defaults", async () => {
  setup();
  await using screen = await render(panel());

  const chatToggle = screen.getByRole("button", { name: "Use each Suite chat's model" });
  await expect.element(chatToggle).toBeVisible();
  expect(chatToggle.element().getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByRole("button", { name: "Wiki synthesis model" }).query()).toBeNull();

  await expect
    .element(screen.getByRole("spinbutton", { name: "Model call timeout" }))
    .toHaveValue(240);
  await expect.element(screen.getByText("Balanced (24,000 characters)")).toBeVisible();
  await expect
    .element(screen.getByRole("switch", { name: "Turn on the wiki for new Suites" }))
    .not.toBeChecked();
  await expect
    .element(screen.getByRole("spinbutton", { name: "Unattended daily call cap" }))
    .toHaveValue(24);
  await expect
    .element(screen.getByRole("spinbutton", { name: "Unattended revised pages per run" }))
    .toHaveValue(40);
  await expect
    .element(screen.getByRole("spinbutton", { name: "Unattended new pages per run" }))
    .toHaveValue(15);
});

it("shows the picker for a custom model and sends nothing until a model is picked", async () => {
  setup();
  await using screen = await render(panel());

  await userEvent.click(screen.getByRole("button", { name: "Custom model" }));
  expect(state.update).not.toHaveBeenCalled();
  await expect.element(screen.getByText("Choose a model")).toBeVisible();

  await userEvent.click(screen.getByRole("button", { name: "Wiki synthesis model" }));
  expect(patches()).toEqual([
    {
      wiki: {
        ...wikiSettings(),
        synthesisModel: {
          mode: "custom",
          modelSelection: { instanceId: "opencode", model: opencodeModel },
        },
      },
    },
  ]);
});

it("switching back to the Suite chat model sends the chat mode", async () => {
  setup({
    wiki: {
      synthesisModel: {
        mode: "custom",
        modelSelection: { instanceId: opencodeInstanceId, model: opencodeModel },
      },
    },
  });
  await using screen = await render(panel());

  await userEvent.click(screen.getByRole("button", { name: "Use each Suite chat's model" }));
  expect(patches()).toEqual([{ wiki: { ...wikiSettings(), synthesisModel: { mode: "chat" } } }]);
});

it("clamps the model call timeout on commit", async () => {
  setup();
  await using screen = await render(panel());

  const timeout = screen.getByRole("spinbutton", { name: "Model call timeout" });
  await userEvent.fill(timeout, "9999");
  await userEvent.tab();
  await expect.element(timeout).toHaveValue(600);
  expect(patches().at(-1)).toEqual({ wiki: { ...wikiSettings(), callTimeoutSeconds: 600 } });

  await userEvent.fill(timeout, "1");
  await userEvent.tab();
  await expect.element(timeout).toHaveValue(60);
  expect(patches().at(-1)).toEqual({ wiki: { ...wikiSettings(), callTimeoutSeconds: 60 } });
});

it("sends the Large extract batch preset", async () => {
  setup();
  await using screen = await render(panel());

  await userEvent.click(screen.getByRole("combobox", { name: "Extract batch size" }));
  await userEvent.click(page.getByRole("option", { name: "Large (48,000 characters)" }));
  expect(patches().at(-1)).toEqual({ wiki: { ...wikiSettings(), extractBatchMaxChars: 48000 } });
});

it("shows a stored non-preset batch size as a custom item", async () => {
  setup({ wiki: { extractBatchMaxChars: 30000 } });
  await using screen = await render(panel());

  await expect.element(screen.getByText("Custom (30,000 characters)")).toBeVisible();
});

it("saves custom instructions on blur", async () => {
  setup();
  await using screen = await render(panel());

  await userEvent.fill(
    screen.getByRole("textbox", { name: "Custom synthesis instructions" }),
    "Prefer short pages.",
  );
  await userEvent.tab();
  expect(patches().at(-1)).toEqual({
    wiki: { ...wikiSettings(), customInstructions: "Prefer short pages." },
  });
});

it("sends the new-Suites default when its switch is toggled", async () => {
  setup();
  await using screen = await render(panel());

  await userEvent.click(screen.getByRole("switch", { name: "Turn on the wiki for new Suites" }));
  expect(patches()).toEqual([{ wiki: { ...wikiSettings(), enableForNewSuites: true } }]);
});

it("sends the three unattended limits", async () => {
  setup();
  await using screen = await render(panel());

  await userEvent.fill(screen.getByRole("spinbutton", { name: "Unattended daily call cap" }), "30");
  await userEvent.tab();
  expect(patches().at(-1)).toEqual({ wiki: { ...wikiSettings(), unattendedDailyCallCap: 30 } });

  await userEvent.fill(
    screen.getByRole("spinbutton", { name: "Unattended revised pages per run" }),
    "50",
  );
  await userEvent.tab();
  expect(patches().at(-1)).toEqual({ wiki: { ...wikiSettings(), unattendedMaxRevisedPages: 50 } });

  await userEvent.fill(
    screen.getByRole("spinbutton", { name: "Unattended new pages per run" }),
    "20",
  );
  await userEvent.tab();
  expect(patches().at(-1)).toEqual({ wiki: { ...wikiSettings(), unattendedMaxCreatedPages: 20 } });
});

it("warns when the saved custom model's provider is off", async () => {
  setup({
    providerEnabled: false,
    wiki: {
      synthesisModel: {
        mode: "custom",
        modelSelection: { instanceId: opencodeInstanceId, model: opencodeModel },
      },
    },
  });
  await using screen = await render(panel());

  await expect
    .element(
      screen.getByText(
        "This model's provider is off. Wiki builds fail until you pick another model.",
      ),
    )
    .toBeVisible();
});

it("renders persisted values after the settings change", async () => {
  setup();
  await using screen = await render(panel());
  await expect
    .element(screen.getByRole("spinbutton", { name: "Model call timeout" }))
    .toHaveValue(240);

  state.settings = {
    ...state.settings!,
    wiki: wikiSettings({
      callTimeoutSeconds: 300,
      synthesisModel: {
        mode: "custom",
        modelSelection: { instanceId: opencodeInstanceId, model: opencodeModel },
      },
    }),
  };
  await screen.rerender(panel());

  await expect
    .element(screen.getByRole("spinbutton", { name: "Model call timeout" }))
    .toHaveValue(300);
  await expect.element(screen.getByRole("button", { name: "Wiki synthesis model" })).toBeVisible();
});

it("toggles a Suite wiki and links to its wiki page", async () => {
  setup();
  await using screen = await render(panel());

  const toggle = screen.getByRole("switch", { name: "Wiki for Active suite" });
  await expect.element(toggle).not.toBeChecked();
  await userEvent.click(toggle);
  expect(state.wikiSetEnabled).toHaveBeenCalledWith({
    environmentId,
    input: { suiteId: SuiteId.make("suite-1"), enabled: true },
  });

  const link = screen.getByRole("link", { name: "Open wiki" });
  await expect.element(link).toBeVisible();
  expect(link.element().getAttribute("href")).toBe(
    `/suites/${environmentId}/${SuiteId.make("suite-1")}/wiki`,
  );
});

it("shows and toggles a Suite's stored daily wiki schedule with no pages", async () => {
  setup();
  state.suites = [
    suite({
      wiki: {
        enabled: true,
        schedule: "daily",
        pageCount: 0,
        lastRunAt: null,
        lastRunState: null,
        stamp: "stamp-1",
      },
    }),
  ];
  await using screen = await render(panel());

  const toggle = screen.getByRole("switch", { name: "Compile daily for Active suite" });
  await expect.element(toggle).toBeChecked();
  await userEvent.click(toggle);
  expect(state.wikiSetSchedule).toHaveBeenCalledWith({
    environmentId,
    input: { suiteId: SuiteId.make("suite-1"), schedule: "off" },
  });
});

it("gates Compile daily and Apply automatically by the schedule permission", async () => {
  setup();
  state.canSetWikiSchedule = false;
  state.suites = [
    suite({
      wiki: {
        enabled: true,
        schedule: "daily",
        autoApply: true,
        pageCount: 0,
        lastRunAt: null,
        lastRunState: null,
        stamp: "stamp-1",
      },
    }),
  ];
  await using screen = await render(panel());

  await expect
    .element(screen.getByRole("switch", { name: "Compile daily for Active suite" }))
    .toBeDisabled();
  await expect
    .element(screen.getByRole("switch", { name: "Apply automatically for Active suite" }))
    .toBeDisabled();
});

it("shows and toggles a Suite's Apply automatically setting", async () => {
  setup();
  state.suites = [
    suite({
      wiki: {
        enabled: true,
        schedule: "daily",
        autoApply: false,
        pageCount: 0,
        lastRunAt: null,
        lastRunState: null,
        stamp: "stamp-1",
      },
    }),
  ];
  state.wikiSetSchedule
    .mockResolvedValueOnce({
      _tag: "Success",
      value: { schedule: "daily", autoApply: true },
    })
    .mockResolvedValueOnce({
      _tag: "Success",
      value: { schedule: "daily", autoApply: false },
    });
  await using screen = await render(panel());

  const toggle = screen.getByRole("switch", { name: "Apply automatically for Active suite" });
  await expect.element(toggle).not.toBeChecked();
  await userEvent.click(toggle);
  expect(state.wikiSetSchedule).toHaveBeenCalledWith({
    environmentId,
    input: { suiteId: SuiteId.make("suite-1"), schedule: "daily", autoApply: true },
  });
  await expect.element(toggle).toBeChecked();
  await userEvent.click(toggle);
  expect(state.wikiSetSchedule).toHaveBeenLastCalledWith({
    environmentId,
    input: { suiteId: SuiteId.make("suite-1"), schedule: "daily", autoApply: false },
  });
  await expect.element(toggle).not.toBeChecked();
});

it("lists eligible projects and fetches a project's wiki state only when expanded", async () => {
  setup();
  const project = {
    id: ProjectId.make("project-1"),
    environmentId,
    title: "Web App",
    workspaceRoot: "/code/web-app",
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-03-01T00:00:00.000Z",
    updatedAt: "2026-03-01T00:00:00.000Z",
    scripts: [],
  };
  state.projects = [
    project,
    {
      ...project,
      id: ProjectId.make("maestro"),
      title: "Maestro Project",
      workspaceRoot: "/code/maestro",
    },
    {
      ...project,
      id: ProjectId.make("scratch-project"),
      title: "Scratch",
      workspaceRoot: "/code/scratch",
      isScratch: true,
    },
  ];
  state.projectWikiIndex.mockResolvedValue(
    AsyncResult.success({
      enabled: true,
      schedule: "daily",
      indexMarkdown: "",
      logMarkdown: "",
      pages: [],
      categories: [],
      pendingClaims: 0,
      openConflicts: 0,
      compiledThrough: null,
      callsToday: 0,
      callCap: 24,
      activeRunId: null,
    }),
  );
  await using screen = await render(panel());

  await expect.element(screen.getByText("Web App")).toBeVisible();
  expect(screen.getByText("Maestro Project").query()).toBeNull();
  expect(screen.getByText("Scratch").query()).toBeNull();
  expect(state.projectWikiIndex).not.toHaveBeenCalled();
  expect(screen.getByRole("switch", { name: "Compile daily for Web App" }).query()).toBeNull();

  await userEvent.click(screen.getByRole("button", { name: "Show wiki controls" }));
  await expect
    .element(screen.getByRole("switch", { name: "Compile daily for Web App" }))
    .toBeChecked();
  expect(state.projectWikiIndex).toHaveBeenCalledWith({
    environmentId,
    input: { projectId: ProjectId.make("project-1") },
  });
  await userEvent.click(screen.getByRole("switch", { name: "Compile daily for Web App" }));
  expect(state.projectWikiSetSchedule).toHaveBeenCalledWith({
    environmentId,
    input: { projectId: ProjectId.make("project-1"), schedule: "off" },
  });
  const link = screen.container.querySelector(
    `#wiki-projects a[href="/projects/${environmentId}/${ProjectId.make("project-1")}/knowledge/wiki"]`,
  );
  expect(link?.textContent).toBe("Open wiki");
});

const project = {
  id: ProjectId.make("project-1"),
  environmentId,
  title: "Web App",
  workspaceRoot: "/code/web-app",
  repositoryIdentity: null,
  defaultModelSelection: null,
  createdAt: "2026-03-01T00:00:00.000Z",
  updatedAt: "2026-03-01T00:00:00.000Z",
  scripts: [],
};

function projectWikiIndex(autoApply: boolean) {
  return {
    enabled: true,
    schedule: "daily" as const,
    autoApply,
    indexMarkdown: "",
    logMarkdown: "",
    pages: [],
    categories: [],
    pendingClaims: 0,
    openConflicts: 0,
    compiledThrough: null,
    callsToday: 0,
    callCap: 24,
    activeRunId: null,
  };
}

it("shows a Suite's Apply automatically switch off when an older server omits autoApply", async () => {
  setup();
  state.suites = [
    suite({
      wiki: {
        enabled: true,
        schedule: "daily",
        autoApply: false,
        pageCount: 0,
        lastRunAt: null,
        lastRunState: null,
        stamp: "stamp-1",
      },
    }),
  ];
  state.wikiSetSchedule.mockResolvedValueOnce({
    _tag: "Success",
    value: { schedule: "daily" },
  });
  await using screen = await render(panel());

  const toggle = screen.getByRole("switch", { name: "Apply automatically for Active suite" });
  await expect.element(toggle).not.toBeChecked();
  await userEvent.click(toggle);
  expect(state.wikiSetSchedule).toHaveBeenCalledWith({
    environmentId,
    input: { suiteId: SuiteId.make("suite-1"), schedule: "daily", autoApply: true },
  });
  await expect.element(toggle).not.toBeChecked();
});

it("shows and toggles a Project's Apply automatically setting", async () => {
  setup();
  state.projects = [project];
  state.projectWikiIndex.mockResolvedValue(AsyncResult.success(projectWikiIndex(true)));
  state.projectWikiSetSchedule
    .mockResolvedValueOnce({
      _tag: "Success",
      value: { schedule: "daily", autoApply: false },
    })
    .mockResolvedValueOnce({
      _tag: "Success",
      value: { schedule: "daily", autoApply: true },
    });
  await using screen = await render(panel());

  await userEvent.click(screen.getByRole("button", { name: "Show wiki controls" }));
  const toggle = screen.getByRole("switch", { name: "Apply automatically for Web App" });
  await expect.element(toggle).toBeChecked();
  await userEvent.click(toggle);
  expect(state.projectWikiSetSchedule).toHaveBeenCalledWith({
    environmentId,
    input: { projectId: ProjectId.make("project-1"), schedule: "daily", autoApply: false },
  });
  await expect.element(toggle).not.toBeChecked();
  await userEvent.click(toggle);
  expect(state.projectWikiSetSchedule).toHaveBeenLastCalledWith({
    environmentId,
    input: { projectId: ProjectId.make("project-1"), schedule: "daily", autoApply: true },
  });
  await expect.element(toggle).toBeChecked();
});

it("shows a Project's Apply automatically switch off when an older server omits autoApply", async () => {
  setup();
  state.projects = [project];
  state.projectWikiIndex.mockResolvedValue(AsyncResult.success(projectWikiIndex(false)));
  state.projectWikiSetSchedule.mockResolvedValueOnce({
    _tag: "Success",
    value: { schedule: "daily" },
  });
  await using screen = await render(panel());

  await userEvent.click(screen.getByRole("button", { name: "Show wiki controls" }));
  const toggle = screen.getByRole("switch", { name: "Apply automatically for Web App" });
  await expect.element(toggle).not.toBeChecked();
  await userEvent.click(toggle);
  expect(state.projectWikiSetSchedule).toHaveBeenCalledWith({
    environmentId,
    input: { projectId: ProjectId.make("project-1"), schedule: "daily", autoApply: true },
  });
  await expect.element(toggle).not.toBeChecked();
});

it("gates a Project's Apply automatically switch by the schedule permission", async () => {
  setup();
  state.canSetWikiSchedule = false;
  state.projects = [project];
  state.projectWikiIndex.mockResolvedValue(AsyncResult.success(projectWikiIndex(true)));
  await using screen = await render(panel());

  await userEvent.click(screen.getByRole("button", { name: "Show wiki controls" }));
  await expect
    .element(screen.getByRole("switch", { name: "Apply automatically for Web App" }))
    .toBeDisabled();
});
