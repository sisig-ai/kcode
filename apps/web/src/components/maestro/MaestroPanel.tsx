import {
  MAESTRO_PROJECT_ID,
  MAESTRO_RUNTIME_MODE,
  MAESTRO_THREAD_TITLE,
  type EnvironmentId,
  type ScopedThreadRef,
} from "@kcode/contracts";
import { scopedThreadKey } from "@kcode/client-runtime/environment";
import { T } from "gt-react";
import { useAtomCommand } from "~/state/use-atom-command";
import { orchestrationEnvironment } from "~/state/orchestration";
import { threadEnvironment } from "~/state/threads";
import { useThreadShell, useThreadShellsForProjectRefs } from "~/state/entities";
import { useComposerDraftStore } from "~/composerDraftStore";
import { useResizableWidth } from "~/hooks/useResizableWidth";
import { newMessageId, newThreadId } from "~/lib/utils";
import { useMaestroStore } from "~/maestroStore";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import ChatView from "../ChatView";
import { toastManager } from "../ui/toast";
import { MaestroEmptyState } from "./MaestroEmptyState";
import { MaestroHeader, type MaestroConversationEntry } from "./MaestroHeader";
import { MaestroSpawnDialog } from "./MaestroSpawnDialog";
import { MaestroThreadFinder } from "./MaestroThreadFinder";
import { useMaestroProviderCatalog } from "./useMaestroProviderCatalog";
import {
  MAESTRO_PANEL_DEFAULT_WIDTH,
  MAESTRO_PANEL_MIN_WIDTH,
  MAESTRO_PANEL_WIDTH_STORAGE_KEY,
  resolveMaestroPanelMaximumWidth,
} from "./maestro.logic";

export interface MaestroPanelProps {
  readonly environmentId: EnvironmentId;
  readonly environments: ReadonlyArray<{ environmentId: EnvironmentId; label: string }>;
  readonly viewportWidth: number;
  readonly onEnvironmentChange: (environmentId: EnvironmentId) => void;
  readonly onCollapse: () => void;
  readonly onHide: () => void;
}

function reportMaestroFailure(title: string) {
  toastManager.add({ type: "error", title });
}

/**
 * The expanded Maestro panel.
 *
 * It is chrome plus a real ChatView: the panel resolves the environment's
 * Maestro conversation with `ensureMaestro`, keeps it subscribed, and renders
 * the ordinary chat surface in `presentation="panel"` so nothing about
 * streaming, approvals, attachments or queued messages is reinvented here.
 */
export function MaestroPanel({
  environmentId,
  environments,
  viewportWidth,
  onEnvironmentChange,
  onCollapse,
  onHide,
}: MaestroPanelProps) {
  const threadRef: ScopedThreadRef | null = useMaestroStore(
    (state) => state.threadRefByEnvironment[environmentId] ?? null,
  );
  const setThreadRef = useMaestroStore((state) => state.setThreadRef);
  const setComposerDraftPrompt = useComposerDraftStore((store) => store.setPrompt);

  const ensureMaestro = useAtomCommand(orchestrationEnvironment.ensureMaestro, {
    reportFailure: false,
  });
  const startTurn = useAtomCommand(threadEnvironment.startTurn, { reportFailure: false });
  const createThread = useAtomCommand(threadEnvironment.create, { reportFailure: false });

  const [ensureFailed, setEnsureFailed] = useState(false);
  const [ensureAttempt, setEnsureAttempt] = useState(0);
  const ensuredForEnvironmentRef = useRef<string | null>(null);
  const { defaultSelection } = useMaestroProviderCatalog(environmentId);
  const [spawnOpen, setSpawnOpen] = useState(false);
  const [finderOpen, setFinderOpen] = useState(false);

  const { width, handlers: widthHandlers } = useResizableWidth({
    storageKey: MAESTRO_PANEL_WIDTH_STORAGE_KEY,
    defaultWidth: MAESTRO_PANEL_DEFAULT_WIDTH,
    minWidth: MAESTRO_PANEL_MIN_WIDTH,
    maxWidth: resolveMaestroPanelMaximumWidth(viewportWidth),
    edge: "left",
  });

  // One ensure per environment per panel mount: the answer is a durable thread,
  // so re-asking on every render would be noise, and re-asking after a history
  // pick would yank the conversation back to the newest one.
  const ensureKey = `${environmentId}:${ensureAttempt}`;
  useEffect(() => {
    if (threadRef !== null) return;
    if (ensuredForEnvironmentRef.current === ensureKey) return;
    ensuredForEnvironmentRef.current = ensureKey;
    let cancelled = false;
    void ensureMaestro({ environmentId, input: {} }).then((result) => {
      if (cancelled) return;
      if (result._tag === "Success") {
        setEnsureFailed(false);
        setThreadRef({
          environmentId,
          threadId: result.value.threadId,
        });
        return;
      }
      setEnsureFailed(true);
    });
    return () => {
      cancelled = true;
    };
  }, [ensureKey, ensureMaestro, environmentId, setThreadRef, threadRef]);

  const projectRefs = useMemo(
    () => [{ environmentId, projectId: MAESTRO_PROJECT_ID }],
    [environmentId],
  );
  const conversationShells = useThreadShellsForProjectRefs(projectRefs);
  const conversations = useMemo<ReadonlyArray<MaestroConversationEntry>>(
    () =>
      [...conversationShells]
        .filter((shell) => shell.archivedAt === null)
        .sort((left, right) => (left.updatedAt < right.updatedAt ? 1 : -1))
        .map((shell) => ({
          threadId: shell.id,
          title: shell.title,
          updatedAt: shell.updatedAt,
          running: shell.latestRun?.status === "running",
        })),
    [conversationShells],
  );

  const thread = useThreadShell(threadRef);
  const running =
    thread?.latestRun?.status === "running" || conversations.some((entry) => entry.running);
  const hasMessages = (thread?.itemCount ?? 0) > 0;
  const threadModelSelection = thread?.modelSelection ?? null;

  const sendToMaestro = useCallback(
    async (text: string) => {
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
          runtimeMode: thread?.runtimeMode ?? MAESTRO_RUNTIME_MODE,
          interactionMode: "default",
          createdAt: new Date().toISOString(),
        },
      });
      if (result._tag === "Failure") {
        reportMaestroFailure("Maestro could not start that turn");
      }
    },
    [startTurn, thread?.runtimeMode, threadRef],
  );

  const startNewConversation = useCallback(async () => {
    const base = threadModelSelection ?? defaultSelection;
    if (base === null) {
      toastManager.add({
        type: "warning",
        title: "No provider available",
        description: "Connect a provider before starting a Maestro conversation.",
      });
      return;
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
      reportMaestroFailure("Could not start a new Maestro conversation");
      return;
    }
    setThreadRef({ environmentId, threadId });
  }, [createThread, defaultSelection, environmentId, setThreadRef, threadModelSelection]);

  const conversation = (() => {
    if (ensureFailed) {
      return (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center">
          <p className="text-sm text-foreground">Maestro could not start</p>
          <p className="text-muted-foreground text-xs">
            The environment did not answer. Retry once it reconnects.
          </p>
          <button
            type="button"
            className="cursor-pointer rounded-md border border-border/60 px-2.5 py-1 text-xs hover:bg-accent"
            onClick={() => {
              setEnsureFailed(false);
              setEnsureAttempt((attempt) => attempt + 1);
            }}
          >
            <T>Retry</T>
          </button>
        </div>
      );
    }
    if (threadRef === null) {
      return (
        <div className="flex flex-1 items-center justify-center p-6">
          <p className="text-muted-foreground text-xs">
            <T>Starting Maestro…</T>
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
          reserveTitleBarControlInset={false}
        />
        {!hasMessages && !running ? (
          <MaestroEmptyState
            onPickSuggestion={(text) => {
              setComposerDraftPrompt(threadRef, text);
            }}
          />
        ) : null}
      </div>
    );
  })();

  return (
    <div
      className="pointer-events-auto fixed top-[calc(var(--workspace-topbar-height)+0.5rem)] right-[var(--workspace-controls-right)] z-(--z-maestro) flex flex-col overflow-hidden rounded-xl border border-border/60 bg-background shadow-xl dark:border-white/8"
      style={{
        width,
        maxWidth: "calc(100vw - 2rem)",
        height: "calc(100dvh - var(--workspace-topbar-height) - 1rem)",
      }}
      data-maestro-panel=""
    >
      {/* A left-edge drag handle: the panel grows away from the viewport edge. */}
      <div
        aria-hidden
        role="separator"
        aria-orientation="vertical"
        className="absolute inset-y-0 left-0 z-20 w-1.5 cursor-col-resize bg-transparent hover:bg-primary/30"
        data-maestro-resize-handle=""
        {...widthHandlers}
      />
      <MaestroHeader
        environmentId={environmentId}
        environments={environments}
        threadRef={threadRef}
        threadTitle={thread?.title ?? null}
        threadModelSelection={threadModelSelection}
        conversations={conversations}
        running={running}
        finderOpen={finderOpen}
        onEnvironmentChange={onEnvironmentChange}
        onSelectConversation={(selectedThreadId) => {
          setThreadRef({ environmentId, threadId: selectedThreadId });
        }}
        onNewConversation={() => {
          void startNewConversation();
        }}
        onToggleFinder={() => setFinderOpen((current) => !current)}
        onOpenSpawn={() => setSpawnOpen(true)}
        onCollapse={onCollapse}
        onHide={onHide}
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
  );
}
