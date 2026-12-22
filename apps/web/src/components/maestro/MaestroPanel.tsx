import {
  MAESTRO_PROJECT_ID,
  MAESTRO_RUNTIME_MODE,
  MAESTRO_THREAD_TITLE,
  type EnvironmentId,
  type ScopedThreadRef,
  type ThreadId,
} from "@kcode/contracts";
import { AVAILABLE_CONNECTION_STATE } from "@kcode/client-runtime/connection";
import { thrownErrorMessage } from "@kcode/client-runtime/errors";
import { scopedThreadKey } from "@kcode/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@kcode/client-runtime/state/runtime";
import { useAtomValue } from "@effect/atom-react";
import * as DateTime from "effect/DateTime";
import { AsyncResult } from "effect/reactivity";
import { T, msg, useMessages } from "gt-react";
import { environmentCatalog } from "~/connection/catalog";
import { useAtomCommand } from "~/state/use-atom-command";
import { isElectron } from "~/env";
import { orchestrationEnvironment } from "~/state/orchestration";
import { environmentThreadShells, threadEnvironment } from "~/state/threads";
import { useEnvironment } from "~/state/environments";
import { useQuietThreadShells, useThreadShell } from "~/state/entities";
import { useEnvironmentShellHasSnapshot } from "~/state/shell";
import { useArchivedThreadSnapshots } from "~/lib/archivedThreadsState";
import { useEnvironmentSettings } from "~/hooks/useSettings";
import { useThreadActions } from "~/hooks/useThreadActions";
import { useComposerDraftStore } from "~/composerDraftStore";
import { useResizableWidth } from "~/hooks/useResizableWidth";
import { cn, newMessageId, newThreadId } from "~/lib/utils";
import { useMaestroStore } from "~/maestroStore";
import { useEffect, useRef, useState } from "react";
import ChatView from "../ChatView";
import { toastManager } from "../ui/toast";
import { MaestroEmptyState } from "./MaestroEmptyState";
import { MaestroHeader } from "./MaestroHeader";
import { MaestroSpawnDialog } from "./MaestroSpawnDialog";
import { MaestroThreadFinder } from "./MaestroThreadFinder";
import { postMaestroWindowMessage } from "./maestroWindow";
import { useMaestroProviderCatalog } from "./useMaestroProviderCatalog";
import {
  MAESTRO_PANEL_DEFAULT_WIDTH,
  MAESTRO_PANEL_MAX_HEIGHT,
  MAESTRO_PANEL_MIN_WIDTH,
  MAESTRO_PANEL_WIDTH_STORAGE_KEY,
  adoptMaestroEnsure,
  maestroChatIsAvailable,
  resolveMaestroCompactPanelSize,
  resolveMaestroEnsureDecision,
  resolveMaestroPanelFrame,
  resolveMaestroPanelMaximumWidth,
  resolveNewMaestroChatModel,
  selectNextMaestroConversation,
  summarizeMaestroThreads,
  type MaestroChatEntry,
  type MaestroEnsureFailure,
  type MaestroEnsureRequest,
  type MaestroPillPosition,
} from "./maestro.logic";
import { useMaestroPanelDrag } from "./useMaestroPanelDrag";

interface MaestroPanelBaseProps {
  readonly environmentId: EnvironmentId;
  readonly environments: ReadonlyArray<{ environmentId: EnvironmentId; label: string }>;
  readonly onEnvironmentChange: (environmentId: EnvironmentId) => void;
}

interface MaestroFloatingPanelProps extends MaestroPanelBaseProps {
  readonly presentation?: "floating";
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly pillPosition?: MaestroPillPosition | null;
  readonly panelPosition?: MaestroPillPosition | null;
  readonly onCollapse?: () => void;
  readonly onHide?: () => void;
  readonly onPopOut?: () => void;
  readonly onPanelMove?: (position: MaestroPillPosition) => void;
  readonly onResetPosition?: () => void;
}

interface MaestroWindowPanelProps extends MaestroPanelBaseProps {
  readonly presentation: "window";
  readonly viewportWidth: number;
  readonly viewportHeight: number;
}

interface MaestroEmbeddedPanelProps extends MaestroPanelBaseProps {
  readonly presentation: "embedded";
  readonly focused?: boolean;
  readonly onToggleFocus?: () => void;
}

export type MaestroPanelProps =
  | MaestroFloatingPanelProps
  | MaestroWindowPanelProps
  | MaestroEmbeddedPanelProps;

function reportMaestroFailure(title: string) {
  toastManager.add({ type: "error", title });
}

/**
 * The expanded Maestro panel: chrome plus the ordinary ChatView, subscribed to
 * the environment's durable Maestro conversation.
 */
export function MaestroPanel(props: MaestroPanelProps) {
  const m = useMessages();
  const { environmentId, environments, onEnvironmentChange } = props;
  const presentation = props.presentation ?? "floating";
  const viewportWidth = props.presentation === "embedded" ? 0 : props.viewportWidth;
  const viewportHeight = props.presentation === "embedded" ? 0 : props.viewportHeight;
  const pillPosition =
    props.presentation === "window" || props.presentation === "embedded"
      ? null
      : (props.pillPosition ?? null);
  const panelPosition =
    props.presentation === "window" || props.presentation === "embedded"
      ? null
      : (props.panelPosition ?? null);
  const onCollapse =
    props.presentation === "embedded" || props.presentation === "window"
      ? undefined
      : props.onCollapse;
  const onHide =
    props.presentation === "embedded" || props.presentation === "window" ? undefined : props.onHide;
  const onPopOut =
    props.presentation === "embedded" || props.presentation === "window"
      ? undefined
      : props.onPopOut;
  const onPanelMove =
    props.presentation === "embedded" || props.presentation === "window"
      ? undefined
      : props.onPanelMove;
  const onResetPosition =
    props.presentation === "embedded" || props.presentation === "window"
      ? undefined
      : props.onResetPosition;
  const focused = props.presentation === "embedded" ? props.focused : undefined;
  const onToggleFocus = props.presentation === "embedded" ? props.onToggleFocus : undefined;
  const [maximized, setMaximized] = useState(false);
  const threadRef: ScopedThreadRef | null = useMaestroStore(
    (state) => state.threadRefByEnvironment[environmentId] ?? null,
  );
  const setThreadRef = useMaestroStore((state) => state.setThreadRef);
  const clearThreadRef = useMaestroStore((state) => state.clearThreadRef);
  const setComposerDraftPrompt = useComposerDraftStore((store) => store.setPrompt);

  const ensureMaestro = useAtomCommand(orchestrationEnvironment.ensureMaestro, {
    reportFailure: false,
  });
  const startTurn = useAtomCommand(threadEnvironment.startTurn, { reportFailure: false });
  const createThread = useAtomCommand(threadEnvironment.create, { reportFailure: false });
  const { archiveThread, unarchiveThread } = useThreadActions();
  const environmentShellReady = useEnvironmentShellHasSnapshot(environmentId);
  const allThreads = useQuietThreadShells();
  const status = summarizeMaestroThreads(allThreads);
  const { snapshots: archivedSnapshots } = useArchivedThreadSnapshots([environmentId], {
    includeMaestroChats: true,
  });
  const [initialThreadRef] = useState(threadRef);
  const validatedInitialRef = useRef(false);

  const [ensureFailure, setEnsureFailure] = useState<MaestroEnsureFailure | null>(null);
  const [ensureAttempt, setEnsureAttempt] = useState(0);
  const ensureRequestRef = useRef<MaestroEnsureRequest<
    Awaited<ReturnType<typeof ensureMaestro>>
  > | null>(null);
  const environment = useEnvironment(environmentId);
  const connectionGeneration = AsyncResult.getOrElse(
    useAtomValue(environmentCatalog.stateAtom(environmentId)),
    () => AVAILABLE_CONNECTION_STATE,
  ).generation;
  const ensureDecision = resolveMaestroEnsureDecision({
    environmentId,
    threadRef,
    connectionPhase: environment?.connection.phase,
    connectionGeneration,
    failure: ensureFailure,
    attempt: ensureAttempt,
  });
  const ensureKey = ensureDecision.kind === "ensure" ? ensureDecision.key : null;
  const { defaultSelection } = useMaestroProviderCatalog(environmentId);
  const configuredMaestroModel = useEnvironmentSettings(
    environmentId,
    (settings) => settings.maestroModelSelection,
  );
  const [spawnOpen, setSpawnOpen] = useState(false);
  const [finderOpen, setFinderOpen] = useState(false);

  const { width, handlers: widthHandlers } = useResizableWidth({
    storageKey: MAESTRO_PANEL_WIDTH_STORAGE_KEY,
    defaultWidth: MAESTRO_PANEL_DEFAULT_WIDTH,
    minWidth: MAESTRO_PANEL_MIN_WIDTH,
    maxWidth: resolveMaestroPanelMaximumWidth(viewportWidth),
    edge: "left",
  });
  const viewport = { width: viewportWidth, height: viewportHeight };
  const dragEnabled = presentation === "floating" && !maximized && onPanelMove !== undefined;
  const panelDrag = useMaestroPanelDrag({
    enabled: dragEnabled,
    viewport,
    size: resolveMaestroCompactPanelSize({ viewport, width }),
    onMove: (position) => onPanelMove?.(position),
  });
  const frame =
    presentation === "window" || presentation === "embedded"
      ? null
      : resolveMaestroPanelFrame({
          maximized,
          viewport,
          pillPosition,
          panelPosition: panelDrag.dragPosition ?? panelPosition,
          width,
        });
  const dockMaestroWindow = () => {
    postMaestroWindowMessage({ type: "dock" });
    window.close();
  };

  // One ensure per environment per panel mount: the answer is a durable thread,
  // so re-asking on every render would be noise, and re-asking after a history
  // pick would yank the conversation back to the newest one.
  // oxlint-disable-next-line kcode/no-unreasoned-state-sync -- keeps the durable Maestro thread in step with the mounted panel
  useEffect(() => {
    if (ensureKey === null) return;
    let cancelled = false;
    const request = adoptMaestroEnsure(ensureRequestRef.current, ensureKey, () =>
      ensureMaestro({ environmentId, input: {} }),
    );
    ensureRequestRef.current = request;
    if (request.applied) return;
    void request.result.then((result) => {
      if (cancelled || request.applied) return;
      request.applied = true;
      if (result._tag === "Success") {
        setEnsureFailure(null);
        setThreadRef({
          environmentId,
          threadId: result.value.threadId,
        });
        return;
      }
      setEnsureFailure({ environmentId, generation: connectionGeneration });
    });
    return () => {
      cancelled = true;
    };
  }, [connectionGeneration, ensureKey, ensureMaestro, environmentId, setThreadRef]);

  const projectRefs = [{ environmentId, projectId: MAESTRO_PROJECT_ID }];
  const conversationShells = useAtomValue(
    environmentThreadShells.threadShellsForProjectRefsAtom(projectRefs),
  );
  const conversations: ReadonlyArray<MaestroChatEntry> = conversationShells
    .filter((shell) => shell.archivedAt === null)
    .map((shell) => ({
      threadId: shell.id,
      title: shell.title,
      updatedAt: shell.updatedAt,
      running: shell.latestRun?.status === "running",
    }));

  const activeChatIds = new Set(conversations.map((chat) => chat.threadId));
  const archivedConversations: ReadonlyArray<MaestroChatEntry> = archivedSnapshots
    .flatMap(({ snapshot }) => snapshot.threads)
    .filter((shell) => shell.projectId === MAESTRO_PROJECT_ID && !activeChatIds.has(shell.id))
    .map((shell) => ({
      threadId: shell.id,
      title: shell.title,
      updatedAt: DateTime.formatIso(shell.updatedAt),
      running: false,
    }));

  // A chat remembered in localStorage outlives the thread it names. Wait for the
  // shell index, then fall back to ensureMaestro instead of opening a missing or
  // archived chat. Only the chat present at mount is checked, so a chat created
  // during this session is never mistaken for a stale one.
  // oxlint-disable-next-line kcode/no-unreasoned-state-sync -- validates the persisted chat against the environment's live shells
  useEffect(() => {
    if (validatedInitialRef.current) return;
    if (!environmentShellReady) return;
    validatedInitialRef.current = true;
    if (initialThreadRef === null) return;
    if (maestroChatIsAvailable(conversations, initialThreadRef.threadId)) return;
    clearThreadRef(environmentId);
  }, [clearThreadRef, conversations, environmentId, environmentShellReady, initialThreadRef]);

  const thread = useThreadShell(threadRef);
  const running =
    thread?.latestRun?.status === "running" || conversations.some((entry) => entry.running);
  const hasMessages = (thread?.itemCount ?? 0) > 0;
  const threadModelSelection = thread?.modelSelection ?? null;

  const sendToMaestro = async (text: string) => {
    if (threadRef === null) return;
    const trimmed = text.trim();
    if (trimmed.length === 0) return;
    const result = await startTurn({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        message: {
          messageId: newMessageId(),
          role: "user",
          text: trimmed,
          attachments: [],
        },
        runtimeMode: MAESTRO_RUNTIME_MODE,
        interactionMode: "default",
        createdAt: new Date().toISOString(),
      },
    });
    if (result._tag === "Failure") {
      reportMaestroFailure(m(msg("I couldn't start that turn.")));
    }
  };

  const startNewConversation = async (): Promise<boolean> => {
    const base = resolveNewMaestroChatModel({
      configured: configuredMaestroModel,
      current: threadModelSelection,
      fallback: defaultSelection,
    });
    if (base === null) {
      toastManager.add({
        type: "warning",
        title: m(msg("I need a provider to start a chat.")),
        description: m(msg("Connect one in Settings, then try again.")),
      });
      return false;
    }
    const threadId = newThreadId();
    const result = await createThread({
      environmentId,
      input: {
        threadId,
        projectId: MAESTRO_PROJECT_ID,
        title: MAESTRO_THREAD_TITLE,
        modelSelection: base,
        runtimeMode: MAESTRO_RUNTIME_MODE,
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdAt: new Date().toISOString(),
      },
    });
    if (result._tag === "Failure") {
      reportMaestroFailure(m(msg("I couldn't start a new chat.")));
      return false;
    }
    setThreadRef({ environmentId, threadId });
    return true;
  };

  const archiveConversation = async (threadId: ThreadId) => {
    const archivingCurrent = threadRef?.threadId === threadId;
    let archived = false;
    const result = await archiveThread(
      { environmentId, threadId },
      {
        onArchived: () => {
          archived = true;
        },
      },
    );
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return;
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: m(msg("I couldn't archive that chat.")),
        description: thrownErrorMessage(error, m) ?? m(msg("Try again in a moment.")),
      });
      return;
    }
    if (!archived || !archivingCurrent) return;
    const next = selectNextMaestroConversation(conversations, threadId);
    if (next !== null) {
      setThreadRef({ environmentId, threadId: next });
      return;
    }
    const started = await startNewConversation();
    if (!started) clearThreadRef(environmentId);
  };

  const unarchiveConversation = async (threadId: ThreadId) => {
    const result = await unarchiveThread({ environmentId, threadId });
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return;
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: m(msg("I couldn't restore that chat.")),
        description: thrownErrorMessage(error, m) ?? m(msg("Try again in a moment.")),
      });
    }
  };

  const conversation = (() => {
    if (ensureDecision.kind === "error") {
      return (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center">
          <p className="text-sm text-foreground">
            <T>I couldn't reach this machine.</T>
          </p>
          <p className="text-muted-foreground text-xs">
            <T>Try again once it reconnects.</T>
          </p>
          <button
            type="button"
            className="cursor-pointer rounded-md border border-border/60 px-2.5 py-1 text-xs hover:bg-accent"
            onClick={() => {
              setEnsureFailure(null);
              setEnsureAttempt((attempt) => attempt + 1);
            }}
          >
            <T>Try again</T>
          </button>
        </div>
      );
    }
    if (threadRef === null) {
      return (
        <div className="flex flex-1 items-center justify-center p-6">
          <p className="text-muted-foreground text-xs">
            <T>Getting ready…</T>
          </p>
        </div>
      );
    }
    return (
      <div className="relative flex min-h-0 flex-1 flex-col" data-maestro-conversation="">
        <ChatView
          key={scopedThreadKey(threadRef)}
          environmentId={threadRef.environmentId}
          threadId={threadRef.threadId}
          routeKind="server"
          presentation="panel"
          panelModelPicker={presentation === "embedded"}
          reserveTitleBarControlInset={false}
        />
        {!hasMessages && !running ? (
          <MaestroEmptyState
            status={status}
            onPickSuggestion={(text) => {
              setComposerDraftPrompt(threadRef, text);
            }}
          />
        ) : null}
      </div>
    );
  })();

  return (
    <>
      {maximized && presentation === "floating" ? (
        <div
          aria-hidden
          data-maestro-backdrop=""
          className="fixed inset-0 z-(--z-maestro) bg-black/40"
          onClick={() => setMaximized(false)}
        />
      ) : null}
      <div
        className={cn(
          "flex flex-col overflow-hidden",
          presentation === "window"
            ? "h-dvh w-full bg-background"
            : presentation === "embedded"
              ? "flex h-full min-h-0 w-full flex-col overflow-hidden bg-card"
              : "pointer-events-auto fixed z-(--z-maestro) rounded-xl border border-border/60 bg-background shadow-xl dark:border-white/8",
          presentation === "floating" && frame === null
            ? "top-[calc(var(--workspace-topbar-height)+0.5rem)] right-[var(--workspace-controls-right)]"
            : null,
        )}
        style={
          frame !== null
            ? {
                left: frame.left,
                top: frame.top,
                width: frame.width,
                height: frame.height,
              }
            : presentation === "window" || presentation === "embedded"
              ? undefined
              : {
                  width,
                  maxWidth: "calc(100vw - 2rem)",
                  height: `min(${MAESTRO_PANEL_MAX_HEIGHT}px, calc(100dvh - var(--workspace-topbar-height) - 1rem))`,
                }
        }
        data-maestro-panel=""
      >
        {presentation === "floating" && !maximized ? (
          /* A left-edge drag handle: the panel grows away from the viewport edge. */
          <div
            aria-hidden
            role="separator"
            aria-orientation="vertical"
            className="absolute inset-y-0 left-0 z-20 w-1.5 cursor-col-resize bg-transparent hover:bg-primary/30"
            data-maestro-resize-handle=""
            {...widthHandlers}
          />
        ) : null}
        <MaestroHeader
          environmentId={environmentId}
          environments={environments}
          threadRef={threadRef}
          threadTitle={thread?.title ?? null}
          threadModelSelection={threadModelSelection}
          conversations={conversations}
          archivedConversations={archivedConversations}
          onEnvironmentChange={onEnvironmentChange}
          onSelectConversation={(selectedThreadId) => {
            setThreadRef({ environmentId, threadId: selectedThreadId });
          }}
          onNewConversation={() => {
            void startNewConversation();
          }}
          onArchiveConversation={(threadId) => {
            void archiveConversation(threadId);
          }}
          onUnarchiveConversation={(threadId) => {
            void unarchiveConversation(threadId);
          }}
          onToggleFinder={() => setFinderOpen((current) => !current)}
          onOpenSpawn={() => setSpawnOpen(true)}
          onCollapse={onCollapse}
          onHide={onHide}
          maximized={presentation === "embedded" ? (focused ?? false) : maximized}
          onMaximize={
            presentation === "embedded"
              ? onToggleFocus
              : presentation === "window"
                ? undefined
                : () => setMaximized((current) => !current)
          }
          focusMode={presentation === "embedded"}
          onPopOut={onPopOut}
          onDock={presentation === "window" ? dockMaestroWindow : undefined}
          hasCustomPosition={
            presentation === "window" || presentation === "embedded"
              ? false
              : pillPosition !== null || panelPosition !== null
          }
          onResetPosition={onResetPosition}
          dragHandlers={dragEnabled ? panelDrag.handlers : undefined}
          dragging={panelDrag.dragging}
          windowChrome={presentation === "window" && isElectron}
        />
        {conversation}

        <MaestroSpawnDialog
          open={spawnOpen}
          environmentId={environmentId}
          onOpenChange={setSpawnOpen}
          onCompose={(message) => {
            void sendToMaestro(message);
          }}
        />
        <MaestroThreadFinder
          open={finderOpen}
          environmentId={environmentId}
          excludeThreadRef={threadRef}
          onOpenChange={setFinderOpen}
          onCompose={(message) => {
            void sendToMaestro(message);
          }}
        />
      </div>
    </>
  );
}
