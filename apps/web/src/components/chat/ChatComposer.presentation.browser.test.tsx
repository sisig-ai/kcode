import { DEFAULT_CLIENT_SETTINGS, DEFAULT_UNIFIED_SETTINGS } from "@kcode/contracts/settings";
import {
  EnvironmentId,
  MAESTRO_PROJECT_ID,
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
import { render, type Screen } from "../../../test/render";
import { type ChatComposerProps, ChatComposer } from "./ChatComposer";

const mocks = vi.hoisted(() => ({
  setModelSelection: null as ((value: unknown) => Promise<AtomCommandResult<void, unknown>>) | null,
}));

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

function composerProps(
  presentation: "page" | "panel",
  options: {
    readonly activeProjectId?: ProjectId;
    readonly routeThreadRef?: typeof threadRef;
    readonly providerStatuses?: ChatComposerProps["providerStatuses"];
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
    maxFileAttachmentBytes: null,
    routeKind: "server",
    routeThreadRef: options.routeThreadRef ?? threadRef,
    draftId: null,
    multipleModelSelections: null,
    supportsMultipleModels: false,
    onMultipleModelSelectionsChange: noop,
    activeThreadId: null,
    activeThread: undefined,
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
    settings: DEFAULT_UNIFIED_SETTINGS,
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
    gitCwd: null,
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
    onPageScrollKeyDown: noop,
    onPageScrollKeyUp: noop,
    onPageScrollRelease: noop,
    editingQueuedAttachments: null,
    onRemoveEditingQueuedAttachment: noop,
    onCompactContext: noop,
    onSend: noop,
    onSteerNextQueuedMessage: () => false,
    onResume: noop,
    onInterrupt: noop,
    onSelectActivePendingUserInputOption: noop,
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
  routeThreadRef,
  providerStatuses,
  panelModelPicker,
  onProviderModelSelect = noop,
}: {
  presentation: "page" | "panel";
  activeProjectId?: ProjectId;
  routeThreadRef?: typeof threadRef;
  providerStatuses?: ChatComposerProps["providerStatuses"];
  panelModelPicker?: boolean;
  onProviderModelSelect?: ChatComposerProps["onProviderModelSelect"];
}) {
  return (
    <AppAtomRegistryProvider>
      <ChatComposer
        {...composerProps(presentation, {
          ...(activeProjectId === undefined ? {} : { activeProjectId }),
          ...(routeThreadRef === undefined ? {} : { routeThreadRef }),
          ...(providerStatuses === undefined ? {} : { providerStatuses }),
        })}
        {...(panelModelPicker === undefined ? {} : { panelModelPicker })}
        onProviderModelSelect={onProviderModelSelect}
      />
    </AppAtomRegistryProvider>
  );
}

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
