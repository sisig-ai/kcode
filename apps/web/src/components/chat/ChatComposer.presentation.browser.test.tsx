import { DEFAULT_CLIENT_SETTINGS, DEFAULT_UNIFIED_SETTINGS } from "@kcode/contracts/settings";
import {
  EnvironmentId,
  MAESTRO_PROJECT_ID,
  SUITES_PROJECT_ID,
  ThreadId,
  type ProjectId,
  type ServerProvider,
} from "@kcode/contracts";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@kcode/shared/keybindings";
import { expect, it } from "vite-plus/test";

import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { CODEX_PROVIDER, ENVIRONMENT_ID, PROJECT_ID } from "../../../test/fakeEnvironment";
import { render, type Screen } from "../../../test/render";
import { type ChatComposerProps, ChatComposer } from "./ChatComposer";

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
  activeProjectId = PROJECT_ID,
): ChatComposerProps {
  return {
    presentation,
    composerDraftTarget: threadRef,
    environmentId: ENVIRONMENT_ID,
    canOperateThread: true,
    attachmentUploadsCapabilityKnown: true,
    supportsAttachmentUploads: true,
    supportsQuestionAttachments: true,
    maxFileAttachmentBytes: null,
    routeKind: "server",
    routeThreadRef: threadRef,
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
    providerStatuses: [provider],
    providerCatalogKnown: true,
    activeProjectDefaultModelSelection: null,
    activeThreadModelSelection: null,
    reportedModelSelection: null,
    activeProjectId,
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
}: {
  presentation: "page" | "panel";
  activeProjectId?: ProjectId;
}) {
  return (
    <AppAtomRegistryProvider>
      <ChatComposer {...composerProps(presentation, activeProjectId)} />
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
