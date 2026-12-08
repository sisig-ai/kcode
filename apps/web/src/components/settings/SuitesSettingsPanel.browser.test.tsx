import { RegistryProvider } from "@effect/atom-react";
import {
  DEFAULT_SUITE_ATTENTION,
  DEFAULT_SUITE_AUTONOMY,
  EnvironmentId,
  ProviderInstanceId,
  SuiteArtifactName,
  SuiteId,
  ThreadId,
} from "@kcode/contracts";
import { DEFAULT_CLIENT_SETTINGS, DEFAULT_UNIFIED_SETTINGS } from "@kcode/contracts/settings";
import type { ScopedSuite } from "@kcode/client-runtime/state/suites";
import type { ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { SuitesSettingsPanel } from "./SuitesSettingsPanel";

const environmentId = EnvironmentId.make("env-a");

const state = vi.hoisted(() => ({
  settings: null as typeof DEFAULT_UNIFIED_SETTINGS | null,
  showArchivedSuites: false,
  showSettledSuiteThreads: false,
  update: vi.fn(),
  updateSuite: vi.fn(),
  canUpdateSuite: true,
  canWriteSettings: true,
  suites: [] as ReadonlyArray<ScopedSuite>,
}));

vi.mock(import("../../state/suites"), async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    useSuites: () => state.suites,
    suiteCommands: {
      updateSuite: { permissionAtom: () => Atom.make(state.canUpdateSuite) },
    },
  } as never;
});
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => state.updateSuite) as never,
}));
vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  useClientSettings: ((selector?: (settings: typeof DEFAULT_CLIENT_SETTINGS) => unknown) => {
    const settings = {
      ...DEFAULT_CLIENT_SETTINGS,
      showArchivedSuites: state.showArchivedSuites,
      showSettledSuiteThreads: state.showSettledSuiteThreads,
    };
    return selector ? selector(settings) : settings;
  }) as never,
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
  }: {
    title: ReactNode;
    description?: ReactNode;
    status?: ReactNode;
    resetAction?: ReactNode;
    control?: ReactNode;
  }) => (
    <div>
      <h3>{title}</h3>
      {description}
      {status ? <p>{status}</p> : null}
      {resetAction}
      {control}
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
    disabled,
    onInstanceModelChange,
  }: {
    triggerAriaLabel: string;
    disabled?: boolean;
    onInstanceModelChange: (instanceId: string, model: string) => void;
  }) => (
    <button
      type="button"
      aria-label={triggerAriaLabel}
      disabled={disabled}
      onClick={() => onInstanceModelChange("instance-a", "model-b")}
    >
      {triggerAriaLabel}
    </button>
  ),
}));
vi.mock("../chat/TraitsPicker", () => ({ TraitsPicker: () => null }));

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
    ...overrides,
  };
}

function setup() {
  state.settings = {
    ...DEFAULT_UNIFIED_SETTINGS,
    suiteModelSelection: { instanceId: ProviderInstanceId.make("instance-a"), model: "model-a" },
    suiteLaunchModelSelection: {
      instanceId: ProviderInstanceId.make("instance-a"),
      model: "model-a",
    },
  };
  state.showArchivedSuites = false;
  state.showSettledSuiteThreads = false;
  state.canUpdateSuite = true;
  state.canWriteSettings = true;
  state.suites = [
    suite({
      members: [
        {
          environmentId,
          threadId: ThreadId.make("member-1"),
          title: "Member thread",
          source: "launched",
          addedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
      artifacts: [
        {
          name: SuiteArtifactName.make("brief.md"),
          revision: 1,
          updatedAt: "2026-01-01T00:00:00.000Z",
          updatedByThreadId: null,
          size: 10,
        },
      ],
    }),
    suite({
      id: SuiteId.make("suite-2"),
      title: "Old suite",
      slug: "old-suite",
      goal: "Already done",
      coordinatorThreadId: ThreadId.make("thread-2"),
      archivedAt: "2026-01-02T00:00:00.000Z",
    }),
  ];
  state.update.mockReset();
  state.updateSuite.mockReset();
  state.updateSuite.mockResolvedValue({ _tag: "Success", value: {} });
}

const panel = () => (
  <RegistryProvider>
    <SuitesSettingsPanel />
  </RegistryProvider>
);

it("saves the Suite agent model and the thread model, and unsets the thread model", async () => {
  setup();
  await using screen = await render(panel());

  await userEvent.click(screen.getByRole("button", { name: "Suite agent model" }));
  expect(state.update.mock.calls.map(([patch]) => patch.suiteModelSelection)).toEqual([
    { instanceId: "instance-a", model: "model-b" },
  ]);

  await userEvent.click(screen.getByRole("button", { name: "Thread model" }));
  expect(state.update.mock.calls.at(-1)?.[0]).toEqual({
    suiteLaunchModelSelection: { instanceId: "instance-a", model: "model-b" },
  });

  await userEvent.click(screen.getByRole("button", { name: "Reset thread model to default" }));
  expect(state.update.mock.calls.at(-1)?.[0]).toEqual({ suiteLaunchModelSelection: null });

  await userEvent.click(screen.getByRole("button", { name: "Reset Suite agent model to default" }));
  expect(state.update.mock.calls.at(-1)?.[0]).toEqual({ suiteModelSelection: null });
});

it("disables the settings controls for a read-only connection", async () => {
  setup();
  state.canWriteSettings = false;
  await using screen = await render(panel());

  await expect.element(screen.getByRole("button", { name: "Suite agent model" })).toBeDisabled();
  await expect.element(screen.getByRole("button", { name: "Thread model" })).toBeDisabled();
  await expect.element(screen.getByRole("switch", { name: "Show archived suites" })).toBeDisabled();
  await expect
    .element(screen.getByRole("switch", { name: "Show settled threads in a suite" }))
    .toBeDisabled();
});

it("toggles archived Suites visibility on the client setting", async () => {
  setup();
  await using screen = await render(panel());

  const toggle = screen.getByRole("switch", { name: "Show archived suites" });
  await expect.element(toggle).not.toBeChecked();
  await userEvent.click(toggle);
  expect(state.update.mock.calls.map(([patch]) => patch.showArchivedSuites)).toEqual([true]);
});

it("toggles settled Suite threads visibility on the client setting", async () => {
  setup();
  await using screen = await render(panel());

  const toggle = screen.getByRole("switch", { name: "Show settled threads in a suite" });
  await expect.element(toggle).not.toBeChecked();
  await userEvent.click(toggle);
  expect(state.update.mock.calls.map(([patch]) => patch.showSettledSuiteThreads)).toEqual([true]);
});

it("toggles Suite trace display on the client setting", async () => {
  setup();
  await using screen = await render(panel());

  const toggle = screen.getByRole("switch", { name: "Show Suite thinking and tool calls" });
  await expect.element(toggle).not.toBeChecked();
  await userEvent.click(toggle);
  expect(state.update.mock.calls.map(([patch]) => patch.showSuiteTraces)).toEqual([true]);
});

it("lists active before archived Suites and archives or unarchives the right one", async () => {
  setup();
  await using screen = await render(panel());

  await expect.element(screen.getByText("Active suite")).toBeVisible();
  await expect.element(screen.getByText("Old suite")).toBeVisible();
  await expect.element(screen.getByText("active-suite")).toBeVisible();
  await expect.element(screen.getByText("1 thread · 1 artifact")).toBeVisible();
  expect(
    screen
      .getByText("Active suite")
      .element()
      .compareDocumentPosition(screen.getByText("Old suite").element()),
  ).toBe(Node.DOCUMENT_POSITION_FOLLOWING);

  await userEvent.click(screen.getByRole("button", { name: "Archive" }));
  expect(state.updateSuite.mock.calls.at(-1)?.[0]).toEqual({
    environmentId,
    input: { suiteId: SuiteId.make("suite-1"), archived: true },
  });

  await userEvent.click(screen.getByRole("button", { name: "Unarchive" }));
  expect(state.updateSuite.mock.calls.at(-1)?.[0]).toEqual({
    environmentId,
    input: { suiteId: SuiteId.make("suite-2"), archived: false },
  });
});
