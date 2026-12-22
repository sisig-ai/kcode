import type { EnvironmentThreadShell } from "@kcode/client-runtime/state/shell";
import { EnvironmentId, ThreadId, type ScopedThreadRef } from "@kcode/contracts";
import * as Option from "effect/Option";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";

// The composer hook keys everything off the selection it receives. Mocking the
// selection keeps this test about the ref plumbing: which ref is resolved, and
// which draft/queue the hook then reads for that thread.
const selectionState = vi.hoisted(() => ({
  current: {} as Record<string, unknown>,
  resolvedRefs: [] as Array<ScopedThreadRef | null>,
}));
const draftsState = vi.hoisted(() => ({
  drafts: {} as Record<string, { text: string; attachments: unknown[]; modelSelection?: unknown }>,
}));

vi.mock("react-native", () => ({ Alert: { alert: vi.fn() } }));
// The environment registry boots the whole connection/runtime graph (Effect
// layer + expo native modules); the hook only posts connection errors there.
vi.mock("./use-remote-environment-registry", () => ({
  setPendingConnectionError: () => undefined,
  useSavedRemoteConnection: () => null,
  useRemoteEnvironmentRuntime: () => null,
}));
vi.mock("@react-navigation/native", () => ({ useRoute: () => ({ params: {} }) }));
// `readEnvironmentScope` lives in the session module, whose connection runtime boots
// expo native modules; the composer only reads the scope check synchronously.
vi.mock("./session", () => ({ readEnvironmentScope: () => true }));
// Preferences reach expo-secure-store through their persistence layer; the
// composer only needs the shape of the result.
vi.mock("./preferences", () => ({ mobilePreferencesAtom: { __kind: "preferences" } }));
vi.mock("../lib/attachmentUpload", () => ({
  prepareTurnAttachments: async () => ({ status: "ready", attachments: [] }),
}));
vi.mock("./queued-run-edit", () => ({
  endQueuedRunEdit: () => undefined,
  getQueuedRunEdit: () => null,
  isQueuedRunEditSaving: () => false,
  keptQueuedEditAttachments: () => [],
  queuedEditDraftKey: (threadKey: string) => threadKey,
  removeQueuedRunEditAttachment: () => undefined,
  resolveQueuedEditPayload: () => null,
  startQueuedRunEditSave: () => null,
  useQueuedRunEdit: () => null,
}));
// client-runtime helpers reach expo modules; the hook only needs their shapes.
vi.mock("@kcode/client-runtime/errors", () => ({ safeErrorLogAttributes: () => ({}) }));
vi.mock("@kcode/client-runtime/state/attachments", () => ({
  clampFileAttachmentUploadBytes: (bytes: number) => bytes,
}));
vi.mock("@kcode/client-runtime/text-paste", () => ({
  nextPastedTextFileName: () => "pasted.txt",
  pastedTextDisposition: () => "insert",
}));
vi.mock("@kcode/client-runtime/state/threads", () => ({
  EMPTY_ENVIRONMENT_THREAD_STATE: {
    data: Option.none(),
    status: "empty",
    error: Option.none(),
    history: {
      historyCursor: null,
      hasMoreHistory: false,
      loading: false,
      error: null,
      expanded: false,
      latestLocalTurnOrdinal: null,
    },
    sequence: 0,
  },
  parseCodexFeedbackCommand: () => null,
  submitCodexFeedback: async () => undefined,
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: { readonly __kind?: string }) => {
    if (atom.__kind === "composer-drafts") return draftsState.drafts;
    if (atom.__kind === "acknowledged") return [];
    if (atom.__kind === "preferences") return { _tag: "Initial", waiting: false };
    return {};
  },
}));
vi.mock("./atom-registry", () => ({
  appAtomRegistry: { get: () => ({}), set: () => undefined },
}));
vi.mock("./use-thread-selection", () => ({
  useThreadSelectionForRef: (ref: ScopedThreadRef | null) => {
    selectionState.resolvedRefs.push(ref);
    return selectionState.current;
  },
  useThreadSelection: () => selectionState.current,
}));
vi.mock("./acknowledged-thread-messages", () => ({
  acknowledgedThreadMessagesAtom: { __kind: "acknowledged" },
}));
vi.mock("./threads", () => ({
  threadEnvironment: { uploadFeedback: { label: "upload-feedback" } },
}));
vi.mock("./orchestration", () => ({ orchestrationEnvironment: {} }));
vi.mock("./query", () => ({ useEnvironmentQuery: () => ({ data: undefined }) }));
vi.mock("./use-atom-command", () => ({ useAtomCommand: () => async () => undefined }));
vi.mock("./thread-outbox", () => ({ enqueueThreadOutboxMessage: async () => undefined }));
vi.mock("./use-thread-outbox", () => ({
  dispatchingQueuedMessageIdAtom: { __kind: "dispatching" },
  dispatchingQueuedMessageIdsAtom: { __kind: "dispatching" },
  useThreadOutboxMessages: () => ({}),
}));
vi.mock("./composer-attachment-uploads", () => ({
  composerAttachmentUploadBlockReason: () => null,
  composerAttachmentUploadsAtom: { __kind: "uploads" },
}));
vi.mock("./pending-thread-creation", () => ({
  pendingThreadCreationMessage: () => ({}),
}));
vi.mock("../features/threads/pending-thread-feed", () => ({
  appendPendingThreadMessages: () => [],
  appendAcceptedThreadMessages: (feed: unknown) => feed,
  selectPendingAcknowledgedMessages: () => [],
}));
vi.mock("../lib/threadActivity", () => ({ buildThreadFeed: () => [] }));
vi.mock("../lib/composerContext", () => ({
  composerContextSendBlockReason: () => null,
  reidentifyComposerContext: () => ({}),
}));
vi.mock("../lib/modelOptions", () => ({
  isModelSelectionUnavailable: () => false,
  resolveThreadModelSelection: (_config: unknown, thread: { readonly modelSelection: unknown }) =>
    thread.modelSelection,
}));
vi.mock("../lib/commandMetadata", () => ({
  makeQueuedMessageMetadata: () => ({ messageId: "m", commandId: "c", createdAt: "now" }),
}));
vi.mock("../lib/uuid", () => ({ uuidv4: () => "uuid" }));
vi.mock("./legacy-plan-mode", () => ({
  resolveProviderInteractionMode: (_provider: unknown, mode: unknown) => mode,
}));
vi.mock("../lib/composerImages", () => ({
  convertPastedImagesToAttachments: async () => [],
  createPastedTextComposerAttachment: async () => ({}),
  pasteComposerClipboard: async () => ({ images: [], text: "" }),
  pickComposerFiles: async () => ({ files: [] }),
  pickComposerMedia: async () => ({ attachments: [] }),
  removePersistedComposerAttachmentFile: async () => undefined,
}));
vi.mock("./use-composer-drafts", () => ({
  composerDraftsAtom: { __kind: "composer-drafts" },
  composerContextImportsAtom: { __kind: "context-imports" },
  useComposerDraft: (key: string | null) =>
    draftsState.drafts[key ?? ""] ?? { text: "", attachments: [] },
  useComposerDraftSettings: (key: string | null) =>
    draftsState.drafts[key ?? ""] ?? { text: "", attachments: [] },
  ensureComposerDraftsLoaded: () => undefined,
  getComposerDraftSnapshot: () => ({ text: "", attachments: [], context: [] }),
  appendComposerDraftAttachments: () => 0,
  captureComposerDraftInsertion: () => ({ text: "", start: 0, end: 0 }),
  countComposerDraftAttachmentsAfterSelection: () => 0,
  insertComposerDraftText: () => undefined,
  insertComposerDraftContext: () => true,
  clearComposerDraftContent: () => undefined,
  mergeComposerDraftContent: async () => undefined,
  removeComposerDraftAttachment: () => undefined,
  scheduleUnusedComposerAttachmentCleanup: () => undefined,
  setComposerDraftText: () => undefined,
  updateComposerDraftSettings: () => undefined,
}));

import { useThreadComposerStateFor } from "./use-thread-composer-state";

const threadRef: ScopedThreadRef = {
  environmentId: EnvironmentId.make("env-local"),
  threadId: ThreadId.make("thread-1"),
};

const shell = {
  id: threadRef.threadId,
  environmentId: threadRef.environmentId,
  projectId: "project",
  title: "Maestro",
  modelSelection: { instanceId: "codex", model: "gpt-5.4" },
  runtimeMode: "approval-required",
  interactionMode: "default",
  latestRun: null,
  runtime: null,
  lineage: {
    parentThreadId: null,
    relationshipToParent: null,
    rootThreadId: threadRef.threadId,
    sideChat: false,
  },
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  hasActionableProposedPlan: false,
  pendingBackgroundTasks: [],
  providerInstanceHistory: [],
  goal: null,
  itemCount: 0,
  visibleItemCount: 0,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  unsettledAt: null,
  snoozedUntil: null,
  snoozedAt: null,
  pinnedAt: null,
  pinOrderKey: null,
  activeOrderKey: null,
  pullRequests: [],
  deletedAt: null,
} as unknown as EnvironmentThreadShell;

function setSelection(thread: EnvironmentThreadShell | null) {
  selectionState.current = {
    selectedThreadRef: thread === null ? null : { ...threadRef },
    selectedThread: thread,
    selectedThreadCreation: null,
    selectedThreadDetailState: {
      data: Option.none(),
      status: "empty",
      error: Option.none(),
      page: Option.none(),
    },
    selectedThreadProject: null,
    selectedEnvironmentConnection: null,
    selectedEnvironmentRuntime: null,
  };
}

function ComposerProbe(props: { readonly threadRef: ScopedThreadRef | null }) {
  const composer = useThreadComposerStateFor(props.threadRef);
  return (
    <span>
      {composer.draftMessage || "draft:none"}
      {"|"}
      {composer.modelSelection?.model ?? "model:none"}
      {"|"}
      {String(composer.selectedThreadQueueCount)}
    </span>
  );
}

describe("useThreadComposerStateFor", () => {
  it("reads the draft for the explicit ref's thread", () => {
    setSelection(shell);
    draftsState.drafts = {
      "env-local:thread-1": {
        text: "hello maestro",
        attachments: [],
        modelSelection: { instanceId: "codex", model: "gpt-5.4" },
      },
    };
    selectionState.resolvedRefs = [];

    expect(renderToStaticMarkup(<ComposerProbe threadRef={threadRef} />)).toBe(
      "<span>hello maestro|gpt-5.4|0</span>",
    );
    expect(selectionState.resolvedRefs).toEqual([threadRef]);
  });

  it("falls back to the thread's model when the draft has none", () => {
    setSelection(shell);
    draftsState.drafts = { "env-local:thread-1": { text: "", attachments: [] } };

    expect(renderToStaticMarkup(<ComposerProbe threadRef={threadRef} />)).toBe(
      "<span>draft:none|gpt-5.4|0</span>",
    );
  });

  it("resolves no thread and no draft without a ref", () => {
    setSelection(null);
    draftsState.drafts = {
      "env-local:thread-1": { text: "leftover", attachments: [] },
    };
    selectionState.resolvedRefs = [];

    expect(renderToStaticMarkup(<ComposerProbe threadRef={null} />)).toBe(
      "<span>draft:none|model:none|0</span>",
    );
    expect(selectionState.resolvedRefs).toEqual([null]);
  });
});
