import { DEFAULT_CLIENT_SETTINGS, DEFAULT_UNIFIED_SETTINGS } from "@kcode/contracts/settings";
import {
  EnvironmentId,
  MAESTRO_PROJECT_ID,
  ProviderDriverKind,
  ProviderInstanceId,
  SUITES_PROJECT_ID,
  ThreadId,
  type ProjectId,
  type ServerProvider,
} from "@kcode/contracts";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@kcode/shared/keybindings";
import { createModelCapabilities } from "@kcode/shared/model";
import type { AtomCommandResult } from "@kcode/client-runtime/state/runtime";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { AppAtomRegistryProvider, appAtomRegistry } from "~/rpc/atomRegistry";
import { CODEX_PROVIDER, ENVIRONMENT_ID, PROJECT_ID } from "../../../test/fakeEnvironment";
import { render, stubGlobal, type Screen } from "../../../test/render";
import { makeThreadFixture } from "../../test-fixtures";
import { chooseAudioDestination } from "../../speech/voiceConsent";
import { type ChatComposerProps, ChatComposer } from "./ChatComposer";

vi.mock("../../speech/appleSpeech", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../speech/appleSpeech")>()),
  useAppleSpeechLocales: () => ["en-US"],
}));

const mocks = vi.hoisted(() => ({
  setModelSelection: null as ((value: unknown) => Promise<AtomCommandResult<void, unknown>>) | null,
  setAdvisor: null as ((value: unknown) => void) | null,
  browseInputs: [] as unknown[],
}));

vi.mock(import("../../state/filesystem"), async (original) => {
  const actual = await original();
  const { AsyncResult, Atom } = await import("effect/reactivity");
  return {
    ...actual,
    useFilesystemReadAccess: () => ({ canReadFiles: true, isPending: false, error: null }),
    filesystemEnvironment: {
      ...actual.filesystemEnvironment,
      browse: (input: { readonly input: { readonly partialPath: string } }) => {
        mocks.browseInputs.push(input);
        return Atom.make(
          AsyncResult.success({
            parentPath: input.input.partialPath,
            entries:
              input.input.partialPath === "/work/repo/"
                ? [{ name: "sub", fullPath: "/work/repo/sub" }]
                : [],
          }),
        );
      },
    },
  };
});

// Kept alive so a shell set before the controls mount is still there when a pick saves.
const shellAtom = Atom.family((_threadId: string) => Atom.make<unknown>(null).pipe(Atom.keepAlive));

vi.mock(import("../../state/use-orchestration-command"), async (importOriginal) => {
  const [actual, { threadEnvironment }] = await Promise.all([
    importOriginal(),
    import("../../state/threads"),
  ]);
  return {
    ...actual,
    useOrchestrationCommand: ((command: unknown) =>
      command === threadEnvironment.setModelSelection
        ? (value: unknown) => mocks.setModelSelection?.(value)
        : command === threadEnvironment.setAdvisor
          ? (value: unknown) => mocks.setAdvisor?.(value)
          : () => {}) as never,
  };
});

vi.mock(import("../../state/threads"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentThreadShells: {
      ...actual.environmentThreadShells,
      threadShellAtom: ((ref: { readonly threadId: string }) => shellAtom(ref.threadId)) as never,
    },
  };
});

const threadRef = {
  environmentId: EnvironmentId.make("environment-render"),
  threadId: ThreadId.make("thread-presentation"),
};

const noop = () => {};

const provider = {
  ...CODEX_PROVIDER,
  slashCommands: [],
  skills: [],
  supportedRuntimeModes: ["approval-required", "full-access"] as const,
} as unknown as ServerProvider;

const claudeFableProvider = {
  ...provider,
  instanceId: ProviderInstanceId.make("claudeAgent"),
  driver: ProviderDriverKind.make("claudeAgent"),
  models: [
    {
      slug: "claude-opus-4-6",
      name: "Claude Opus 4.6",
      isCustom: false,
      capabilities: null,
    },
    {
      slug: "claude-fable-5-2",
      name: "Claude Fable 5.2",
      isCustom: false,
      capabilities: null,
    },
  ],
} as unknown as ServerProvider;

const opencodeFableProvider = {
  ...provider,
  instanceId: ProviderInstanceId.make("opencode"),
  driver: ProviderDriverKind.make("opencode"),
  models: [
    {
      slug: "opencode/claude-fable-5-2",
      name: "Claude Fable 5.2",
      isCustom: false,
      capabilities: null,
    },
  ],
} as unknown as ServerProvider;

function composerProps(
  presentation: "page" | "panel",
  options: {
    readonly activeProjectId?: ProjectId;
    readonly activeThread?: ChatComposerProps["activeThread"];
    readonly routeThreadRef?: typeof threadRef;
    readonly providerStatuses?: ChatComposerProps["providerStatuses"];
    readonly settings?: ChatComposerProps["settings"];
    readonly gitCwd?: string | null;
    readonly maxFileAttachmentBytes?: number | null;
  } = {},
): ChatComposerProps {
  return {
    presentation,
    composerDraftTarget: options.routeThreadRef ?? threadRef,
    environmentId: ENVIRONMENT_ID,
    canOperateThread: true,
    attachmentUploadsCapabilityKnown: true,
    supportsAttachmentUploads: true,
    supportsQuestionAttachments: true,
    maxFileAttachmentBytes: options.maxFileAttachmentBytes ?? null,
    routeKind: "server",
    routeThreadRef: options.routeThreadRef ?? threadRef,
    draftId: null,
    multipleModelSelections: null,
    supportsMultipleModels: false,
    onMultipleModelSelectionsChange: noop,
    activeThreadId: null,
    activeThread: options.activeThread,
    activeThreadRuns: [],
    readPromptHistory: () => ({ entries: [], earlier: null }),
    forceExpandedOnMobile: false,
    projectSelectionRequired: false,
    phase: "ready",
    canInterrupt: false,
    isSendBusy: false,
    canResume: false,
    sendDisabledReason: null,
    isPreparingWorktree: false,
    canSteer: false,
    bannerItems: [],
    resumeCompactionTokens: null,
    keepFullHistory: false,
    onToggleKeepFullHistory: noop,
    environmentUnavailable: null,
    activePendingApproval: null,
    pendingApprovals: [],
    onHeldRequestIdsChange: noop,
    pendingUserInputs: [],
    activePendingIsResponding: false,
    respondingRequestIds: [],
    runtimeMode: "full-access",
    defaultRuntimeMode: "approval-required",
    lockedProvider: null,
    providerStatuses: options.providerStatuses ?? [provider],
    providerCatalogKnown: true,
    activeProjectDefaultModelSelection: null,
    activeThreadModelSelection: null,
    reportedModelSelection: null,
    activeProjectId: options.activeProjectId ?? PROJECT_ID,
    projectName: "render",
    compactThreadUnavailable: true,
    compactDisabled: true,
    resolvedTheme: "light",
    settings: options.settings ?? DEFAULT_UNIFIED_SETTINGS,
    keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
    getShortcutContext: () => ({
      terminalFocus: false,
      terminalOpen: false,
      previewFocus: false,
      previewOpen: false,
      isWeb: true,
      isDesktop: false,
    }),
    terminalOpen: false,
    gitCwd: options.gitCwd ?? null,
    pullRequestProjectId: null,
    pullRequestRepository: null,
    threadPullRequests: undefined,
    onComposerOverlayHeightChange: noop,
    permissionsShownInStrip: false,
    promptRef: { current: "" },
    composerImagesRef: { current: [] },
    composerFilesRef: { current: [] },
    composerTerminalContextsRef: { current: [] },
    composerRef: { current: null },
    onPageScrollKeyDown: () => false,
    onPageScrollKeyUp: noop,
    onPageScrollRelease: noop,
    editingQueuedAttachments: null,
    onRemoveEditingQueuedAttachment: noop,
    onCompactContext: noop,
    onSend: noop,
    onSteerNextQueuedMessage: () => false,
    onResume: noop,
    onInterrupt: noop,
    onSelectActivePendingUserInputOption: () => false,
    onAdvanceActivePendingUserInput: noop,
    onDismissActivePendingUserInput: noop,
    onPreviousActivePendingUserInputQuestion: noop,
    onChangeActivePendingUserInputCustomAnswer: noop,
    onProviderModelSelect: noop,
    onOpenProviderSetup: noop,
    getModelDisabledReason: () => null,
    handleRuntimeModeChange: noop,
    focusComposer: noop,
    scheduleComposerFocus: noop,
    setThreadError: noop,
    onExpandImage: noop,
    onFileOpen: noop,
  };
}

function Composer({
  presentation,
  activeProjectId,
  activeThread,
  routeThreadRef,
  providerStatuses,
  settings,
  gitCwd,
  maxFileAttachmentBytes,
  panelModelPicker,
  onProviderModelSelect = noop,
}: {
  presentation: "page" | "panel";
  activeProjectId?: ProjectId;
  activeThread?: ChatComposerProps["activeThread"];
  routeThreadRef?: typeof threadRef;
  providerStatuses?: ChatComposerProps["providerStatuses"];
  settings?: ChatComposerProps["settings"];
  gitCwd?: string | null;
  maxFileAttachmentBytes?: number | null;
  panelModelPicker?: boolean;
  onProviderModelSelect?: ChatComposerProps["onProviderModelSelect"];
}) {
  return (
    <AppAtomRegistryProvider>
      <ChatComposer
        {...composerProps(presentation, {
          ...(activeProjectId === undefined ? {} : { activeProjectId }),
          ...(activeThread === undefined ? {} : { activeThread }),
          ...(routeThreadRef === undefined ? {} : { routeThreadRef }),
          ...(providerStatuses === undefined ? {} : { providerStatuses }),
          ...(settings === undefined ? {} : { settings }),
          ...(gitCwd === undefined ? {} : { gitCwd }),
          ...(maxFileAttachmentBytes === undefined ? {} : { maxFileAttachmentBytes }),
        })}
        {...(panelModelPicker === undefined ? {} : { panelModelPicker })}
        onProviderModelSelect={onProviderModelSelect}
      />
    </AppAtomRegistryProvider>
  );
}

it("uses the thread environment's folder browser in a browser", async () => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(1280, 800);
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  mocks.browseInputs = [];
  await using screen = await render(
    <Composer presentation="page" gitCwd="/work/repo" maxFileAttachmentBytes={10 * 1024 * 1024} />,
  );
  await userEvent.click(screen.getByRole("button", { name: "Attach files or a folder" }));
  await userEvent.click(page.getByRole("menuitem", { name: "Folder…" }));
  await expect.element(page.getByRole("dialog")).toBeVisible();
  await vi.waitFor(() => expect(mocks.browseInputs).toHaveLength(1));
  expect(mocks.browseInputs[0]).toEqual({
    environmentId: ENVIRONMENT_ID,
    input: { partialPath: "/work/repo/", cwd: "/work/repo" },
  });
  await expect.element(page.getByRole("button", { name: "sub" })).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: "sub" }));
  await vi.waitFor(() =>
    expect(mocks.browseInputs[1]).toEqual({
      environmentId: ENVIRONMENT_ID,
      input: { partialPath: "/work/repo/sub/", cwd: "/work/repo" },
    }),
  );
  const add = page.getByRole("button", { name: "Add folder", exact: true });
  await expect.element(add).toBeEnabled();
  (add.element() as HTMLButtonElement).click();
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
});

it("shows the microphone disabled with an HTTPS reason on an insecure origin", async () => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(1280, 800);
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  using _insecure = stubGlobal("isSecureContext", false);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  chooseAudioDestination({ kind: "device" });
  try {
    await using screen = await render(<Composer presentation="page" />);
    const mic = screen.getByRole("button", { name: "Start voice input" });
    await expect.element(mic).toBeVisible();
    expect(mic.element().getAttribute("aria-disabled")).toBe("true");
    await userEvent.hover(mic);
    await expect.element(page.getByText("Recording needs HTTPS.")).toBeVisible();
  } finally {
    localStorage.removeItem("kcode:voice-audio-grant:v1");
  }
});

it("hides the runtime-mode control in the panel presentation", async () => {
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await using screen = await render(<Composer presentation="panel" />);

  await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Permissions: Full access" }))
    .not.toBeInTheDocument();
});

it("keeps the model picker, without permissions, in a panel that asks for it", async () => {
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await using screen = await render(<Composer presentation="panel" panelModelPicker />);

  await expect.element(screen.getByTestId("composer-editor")).toBeVisible();
  const trigger = screen.getByRole("button", { name: /GPT-5\.4/ });
  await expect.element(trigger).toBeVisible();
  expect(trigger.element().getAttribute("data-composer-shortcut")).toBe("composer.effort");

  await userEvent.click(trigger);
  await expect.element(page.getByRole("option", { name: /GPT-5\.5/ })).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Permissions: Full access" }))
    .not.toBeInTheDocument();
});

it("picks a model from the panel model picker", async () => {
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const onProviderModelSelect = vi.fn();
  await using screen = await render(
    <Composer
      presentation="panel"
      panelModelPicker
      onProviderModelSelect={onProviderModelSelect}
    />,
  );

  await userEvent.click(screen.getByRole("button", { name: /GPT-5\.4/ }));
  await userEvent.click(page.getByRole("option", { name: /GPT-5\.5/ }));

  expect(onProviderModelSelect).toHaveBeenCalledWith(ProviderInstanceId.make("codex"), "gpt-5.5");
});

it("dispatches the thread model selection when the panel effort changes", async () => {
  const setModelSelection = vi.fn<(value: unknown) => Promise<AtomCommandResult<void, unknown>>>(
    async () => AsyncResult.success(undefined),
  );
  mocks.setModelSelection = setModelSelection as never;
  const effortThreadRef = {
    environmentId: ENVIRONMENT_ID,
    threadId: ThreadId.make("thread-presentation-effort"),
  };
  appAtomRegistry.set(shellAtom(effortThreadRef.threadId), {
    id: effortThreadRef.threadId,
    environmentId: effortThreadRef.environmentId,
    modelSelection: { instanceId: "codex", model: "gpt-5.4" },
  });
  const effortProvider = {
    ...provider,
    models: [
      {
        slug: "gpt-5.4",
        name: "GPT-5.4",
        isCustom: false,
        capabilities: createModelCapabilities({
          optionDescriptors: [
            {
              id: "reasoningEffort",
              label: "Reasoning effort",
              type: "select",
              options: [
                { id: "low", label: "Low", isDefault: true },
                { id: "high", label: "High" },
              ],
              currentValue: "low",
            },
          ],
        }),
      },
      ...provider.models.slice(1),
    ],
  } as unknown as ServerProvider;
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await using screen = await render(
    <Composer
      presentation="panel"
      panelModelPicker
      routeThreadRef={effortThreadRef}
      providerStatuses={[effortProvider]}
    />,
  );

  await userEvent.click(screen.getByRole("button", { name: /GPT-5\.4/ }));
  await userEvent.click(page.getByRole("radio", { name: "High" }));

  await vi.waitFor(() => expect(setModelSelection).toHaveBeenCalled());
  expect(setModelSelection.mock.calls[0]?.[0]).toMatchObject({
    environmentId: ENVIRONMENT_ID,
    input: {
      threadId: effortThreadRef.threadId,
      modelSelection: {
        instanceId: "codex",
        model: "gpt-5.4",
        options: [{ id: "reasoningEffort", value: "high" }],
      },
    },
  });
});

it("keeps the runtime-mode control on the page", async () => {
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await using screen = await render(<Composer presentation="page" />);

  await expect
    .element(screen.getByRole("button", { name: "Permissions: Full access" }))
    .toBeVisible();
});

const placeholderOf = (screen: Screen) =>
  screen.getByTestId("composer-editor").element().getAttribute("aria-placeholder");

it("names Maestro in a Maestro panel and the Suite agent in a Suite panel", async () => {
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await using maestro = await render(
    <Composer presentation="panel" activeProjectId={MAESTRO_PROJECT_ID} />,
  );
  await expect.element(maestro.getByTestId("composer-editor")).toBeVisible();
  expect(placeholderOf(maestro)).toBe("Ask Maestro…");

  await using suite = await render(
    <Composer presentation="panel" activeProjectId={SUITES_PROJECT_ID} />,
  );
  await expect.element(suite.getByTestId("composer-editor")).toBeVisible();
  expect(placeholderOf(suite)).toBe("Ask the Suite agent…");
  // A Suite agent chat hides the same workspace controls as Maestro's panel.
  await expect
    .element(suite.getByRole("button", { name: "Permissions: Full access" }))
    .not.toBeInTheDocument();
});

it.each([
  { presentation: "page" as const, panelModelPicker: undefined },
  { presentation: "panel" as const, panelModelPicker: true },
])(
  "puts the text input above the controls row at full width ($presentation)",
  async ({ presentation, panelModelPicker }) => {
    // Only the geometry tests measure layout, so only they load the real stylesheet.
    await import("~/index.css");
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1280, 800);
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
    };
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    await using screen = await render(
      <Composer
        presentation={presentation}
        {...(panelModelPicker === undefined ? {} : { panelModelPicker })}
      />,
    );

    const editor = screen.getByTestId("composer-editor");
    await expect.element(editor).toBeVisible();
    const trigger = screen.getByRole("button", { name: /GPT-5\.4/ });
    await expect.element(trigger).toBeVisible();
    const send = screen.getByRole("button", { name: "Submit message" });
    const footer = screen.container.querySelector<HTMLElement>(
      '[data-chat-composer-footer="true"]',
    )!;
    const body = screen.container.querySelector<HTMLElement>('[data-chat-composer-body="true"]')!;

    const editorRect = editor.element().getBoundingClientRect();
    const footerRect = footer.getBoundingClientRect();
    const bodyRect = body.getBoundingClientRect();
    const triggerRect = trigger.element().getBoundingClientRect();
    const sendRect = send.element().getBoundingClientRect();

    expect(editorRect.bottom).toBeLessThanOrEqual(footerRect.top);
    expect(editorRect.width).toBeGreaterThanOrEqual(bodyRect.width * 0.85);
    expect(triggerRect.top).toBeGreaterThanOrEqual(editorRect.bottom);
    expect(triggerRect.left).toBeLessThan(sendRect.left);
  },
);

it("keeps the panel controls from overlapping in a narrow composer", async () => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(1280, 800);
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  // Only the geometry tests measure layout, so only they load the real stylesheet.
  await import("~/index.css");
  const modelSelection = {
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt-5.4",
  };
  const baseThread = makeThreadFixture({
    environmentId: ENVIRONMENT_ID,
    id: ThreadId.make("thread-presentation-advisor"),
    title: "Advisor thread",
    modelSelection,
  });
  const advisorThread = {
    ...baseThread,
    source: { ...baseThread.source, advisor: { mode: "custom" as const, modelSelection } },
  };
  await using screen = await render(
    <div style={{ width: 340 }}>
      <Composer presentation="panel" panelModelPicker activeThread={advisorThread} />
    </div>,
  );

  const trigger = screen.getByRole("button", { name: /GPT-5\.4/ });
  await expect.element(trigger).toBeVisible();
  await expect.element(screen.getByRole("button", { name: /Advisor:/ })).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Permissions: Full access" }))
    .not.toBeInTheDocument();

  const footerControls = screen.container.querySelector<HTMLElement>(
    '[data-chat-composer-footer-controls="true"]',
  )!;
  const send = screen.getByRole("button", { name: "Submit message" });

  await vi.waitFor(() => {
    const rects = [...footerControls.querySelectorAll<HTMLElement>("button")]
      .filter(
        (control) =>
          control.checkVisibility({ checkVisibilityCSS: true }) &&
          control.getBoundingClientRect().width > 0,
      )
      .map((control) => control.getBoundingClientRect())
      .sort((a, b) => a.left - b.left);
    expect(rects.length).toBeGreaterThanOrEqual(2);
    expect(rects[0]!.width).toBeGreaterThan(0);
    for (let index = 1; index < rects.length; index += 1) {
      expect(rects[index - 1]!.right).toBeLessThanOrEqual(rects[index]!.left);
    }
    const last = rects[rects.length - 1]!;
    expect(last.right).toBeLessThanOrEqual(footerControls.getBoundingClientRect().right);
    expect(last.right).toBeLessThanOrEqual(send.element().getBoundingClientRect().left);
    expect(trigger.element().getBoundingClientRect().width).toBeGreaterThan(0);
  });
});

it("groups advisor models by provider and shows the provider on the trigger", async () => {
  const setAdvisor = vi.fn();
  mocks.setAdvisor = setAdvisor;
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const baseThread = makeThreadFixture({
    environmentId: ENVIRONMENT_ID,
    id: ThreadId.make("thread-presentation-advisor-provider"),
    title: "Advisor provider thread",
    modelSelection: {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-opus-4-6",
    },
  });
  const advisorThread = (instanceId: ProviderInstanceId, model: string) => ({
    ...baseThread,
    source: {
      ...baseThread.source,
      advisor: { mode: "custom" as const, modelSelection: { instanceId, model } },
    },
  });
  const providerStatuses = [claudeFableProvider, opencodeFableProvider];
  const opencodeInstanceId = ProviderInstanceId.make("opencode");
  const settings = {
    ...DEFAULT_UNIFIED_SETTINGS,
    providerInstances: {
      ...DEFAULT_UNIFIED_SETTINGS.providerInstances,
      [opencodeInstanceId]: { driver: ProviderDriverKind.make("opencode"), enabled: true },
    },
  };
  await using screen = await render(
    <Composer
      presentation="panel"
      panelModelPicker
      activeThread={advisorThread(opencodeInstanceId, "opencode/claude-fable-5-2")}
      providerStatuses={providerStatuses}
      settings={settings}
    />,
  );

  const trigger = screen.getByRole("button", { name: "Advisor: Claude Fable 5.2 · OpenCode" });
  await expect.element(trigger).toBeVisible();
  expect(trigger.element().getAttribute("title")).toBe("Advisor: Claude Fable 5.2 · OpenCode");

  await userEvent.click(trigger);
  await expect.element(page.getByRole("menuitemradio", { name: "Off" })).toBeVisible();
  const headers = [...document.querySelectorAll<HTMLElement>("[data-advisor-provider-group]")];
  expect(headers.map((header) => header.getAttribute("data-advisor-provider-group"))).toEqual([
    "claudeAgent",
    "opencode",
  ]);
  const rowsFor = (header: HTMLElement) => [
    ...header.parentElement!.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
  ];
  const claudeRow = rowsFor(headers[0]!).find((row) => row.textContent === "Claude Fable 5.2")!;
  expect(claudeRow).toBeDefined();
  expect(rowsFor(headers[1]!).some((row) => row.textContent === "Claude Fable 5.2")).toBe(true);

  await userEvent.click(page.elementLocator(claudeRow));
  await vi.waitFor(() => expect(setAdvisor).toHaveBeenCalled());
  expect(setAdvisor.mock.calls[0]?.[0]).toMatchObject({
    environmentId: ENVIRONMENT_ID,
    input: {
      threadId: threadRef.threadId,
      advisor: {
        mode: "custom",
        modelSelection: { instanceId: "claudeAgent", model: "claude-fable-5-2" },
      },
    },
  });

  await screen.rerender(
    <Composer
      presentation="panel"
      panelModelPicker
      activeThread={advisorThread(ProviderInstanceId.make("claudeAgent"), "claude-fable-5-2")}
      providerStatuses={providerStatuses}
      settings={settings}
    />,
  );
  await expect
    .element(screen.getByRole("button", { name: "Advisor: Claude Fable 5.2 · Claude" }))
    .toBeVisible();
});
