import { thrownErrorMessage } from "@kcode/client-runtime/errors";
import type { ScopedSuite } from "@kcode/client-runtime/state/suites";
import { squashAtomCommandFailure } from "@kcode/client-runtime/state/runtime";
import {
  SUITE_ARTIFACT_CONTENT_MAX_LENGTH,
  SUITE_ARTIFACT_NAME_MAX_LENGTH,
  type EnvironmentId,
  type SuiteArtifact,
} from "@kcode/contracts";
import { useAtomValue } from "@effect/atom-react";
import { msg, T, useGT, useMessages } from "gt-react";
import { ArrowLeftIcon, PencilIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";

import { formatRelativeTimeLabel } from "~/timestampFormat";
import { suiteCommands } from "../../state/suites";
import { useAtomCommand } from "../../state/use-atom-command";
import ChatMarkdown from "../ChatMarkdown";
import { ArtifactKanbanLinks } from "./kanban/ArtifactKanbanLinks";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Spinner } from "../ui/spinner";
import { SuitePanelHeader } from "./SuitePanelHeader";

type ArtifactLoad =
  | { readonly status: "loading" }
  | { readonly status: "error"; readonly message: string }
  | { readonly status: "ready"; readonly artifact: SuiteArtifact };

type ArtifactDraft = {
  readonly name: string;
  readonly content: string;
};

const EMPTY_DRAFT: ArtifactDraft = { name: "", content: "" };

export function SuiteArtifactsPanel({
  environmentId,
  suite,
  initialArtifact,
}: {
  readonly environmentId: EnvironmentId;
  readonly suite: ScopedSuite;
  readonly initialArtifact?: string | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const readArtifact = useAtomCommand(suiteCommands.readSuiteArtifact, { reportFailure: false });
  const writeArtifact = useAtomCommand(suiteCommands.writeSuiteArtifact, { reportFailure: false });
  const deleteArtifact = useAtomCommand(suiteCommands.deleteSuiteArtifact, {
    reportFailure: false,
  });
  const canWrite = useAtomValue(suiteCommands.writeSuiteArtifact.permissionAtom(environmentId));
  const canDelete = useAtomValue(suiteCommands.deleteSuiteArtifact.permissionAtom(environmentId));
  const [selected, setSelected] = useState<string | null>(initialArtifact ?? null);
  const [loaded, setLoaded] = useState<ArtifactLoad>({ status: "loading" });
  const [draft, setDraft] = useState<ArtifactDraft>(EMPTY_DRAFT);
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);

  const suiteId = suite.id;
  const summary = selected === null ? undefined : suite.artifacts.find((a) => a.name === selected);
  const summaryRevision = summary?.revision ?? null;

  // oxlint-disable-next-line kcode/no-unreasoned-state-sync -- reads the open artifact from the server, and again when the snapshot reports a newer revision
  useEffect(
    () => {
      if (selected === null || editing) return;
      let cancelled = false;
      void readArtifact({ environmentId, input: { suiteId, name: selected } }).then((result) => {
        if (cancelled) return;
        setLoaded(
          result._tag === "Success"
            ? { status: "ready", artifact: result.value }
            : {
                status: "error",
                message:
                  thrownErrorMessage(squashAtomCommandFailure(result), m) ??
                  m(msg("I couldn't load that artifact.")),
              },
        );
      });
      return () => {
        cancelled = true;
      };
    },
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- a newer snapshot revision or an explicit reload re-reads the open artifact
    [editing, environmentId, m, readArtifact, reloadNonce, selected, suiteId, summaryRevision],
  );

  const open = (name: string) => {
    setFailure(null);
    setEditing(false);
    setCreating(false);
    setSelected(name);
    setLoaded({ status: "loading" });
  };

  const backToList = () => {
    setFailure(null);
    setEditing(false);
    setCreating(false);
    setSelected(null);
  };

  const startEditing = () => {
    if (loaded.status !== "ready") return;
    setDraft({ name: loaded.artifact.name, content: loaded.artifact.content });
    setFailure(null);
    setEditing(true);
  };

  const cancelEditing = () => {
    setFailure(null);
    setEditing(false);
  };

  const reload = () => {
    setFailure(null);
    setEditing(false);
    setLoaded({ status: "loading" });
    setReloadNonce((nonce) => nonce + 1);
  };

  const saveEdit = async () => {
    if (selected === null || loaded.status !== "ready") return;
    const result = await writeArtifact({
      environmentId,
      input: {
        suiteId,
        name: selected,
        content: draft.content,
        expectedRevision: loaded.artifact.revision,
      },
    });
    if (result._tag === "Failure") {
      setFailure(
        thrownErrorMessage(squashAtomCommandFailure(result), m) ??
          m(msg("I couldn't save that artifact.")),
      );
      return;
    }
    setFailure(null);
    setEditing(false);
  };

  const saveNew = async () => {
    const name = draft.name.trim();
    if (name.length === 0) {
      setFailure(gt`Give the artifact a name.`);
      return;
    }
    if (suite.artifacts.some((artifact) => artifact.name === name)) {
      setFailure(gt`An artifact with this name already exists.`);
      return;
    }
    const result = await writeArtifact({
      environmentId,
      input: { suiteId, name, content: draft.content },
    });
    if (result._tag === "Failure") {
      setFailure(
        thrownErrorMessage(squashAtomCommandFailure(result), m) ??
          m(msg("I couldn't save that artifact.")),
      );
      return;
    }
    setFailure(null);
    setCreating(false);
    setSelected(result.value.name);
    setLoaded({ status: "ready", artifact: result.value });
  };

  const confirmDelete = async () => {
    if (selected === null) return;
    const result = await deleteArtifact({
      environmentId,
      input: { suiteId, name: selected },
    });
    setConfirmingDelete(false);
    if (result._tag === "Failure") {
      setFailure(
        thrownErrorMessage(squashAtomCommandFailure(result), m) ??
          m(msg("I couldn't delete that artifact.")),
      );
      return;
    }
    backToList();
  };

  if (creating) {
    return (
      <ArtifactEditor
        heading={<T>New artifact</T>}
        name={draft.name}
        content={draft.content}
        failure={failure}
        saveDisabled={!canWrite}
        onNameChange={(name) => setDraft((current) => ({ ...current, name }))}
        onContentChange={(content) => setDraft((current) => ({ ...current, content }))}
        onSave={() => void saveNew()}
        onCancel={backToList}
      />
    );
  }

  if (selected === null) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <SuitePanelHeader
          title={<T>Artifacts</T>}
          action={
            <Button
              size="xs"
              variant="ghost"
              disabled={!canWrite}
              onClick={() => {
                setDraft(EMPTY_DRAFT);
                setFailure(null);
                setCreating(true);
              }}
            >
              <PlusIcon />
              <T>New artifact</T>
            </Button>
          }
        />
        {suite.artifacts.length === 0 ? (
          <p className="px-3 py-4 text-muted-foreground text-xs">
            <T>No artifacts yet. The Suite agent and its threads write shared documents here.</T>
          </p>
        ) : (
          <ul className="flex min-h-0 flex-1 flex-col overflow-y-auto py-1">
            {[...suite.artifacts]
              .sort((left, right) => (left.updatedAt < right.updatedAt ? 1 : -1))
              .map((artifact) => (
                <li key={artifact.name}>
                  <button
                    type="button"
                    className="flex w-full cursor-pointer items-baseline gap-2 rounded-md px-3 py-2 text-left hover:bg-accent/60 focus-visible:outline-2 focus-visible:outline-ring"
                    onClick={() => open(artifact.name)}
                  >
                    <span className="min-w-0 flex-1 truncate text-foreground text-xs">
                      {artifact.name}
                    </span>
                    <span className="shrink-0 whitespace-nowrap text-muted-foreground text-xs">
                      {gt`rev ${{ revision: artifact.revision }}`}
                    </span>
                    <span className="shrink-0 whitespace-nowrap text-muted-foreground text-xs">
                      {formatRelativeTimeLabel(artifact.updatedAt, undefined, m)}
                    </span>
                  </button>
                </li>
              ))}
          </ul>
        )}
      </div>
    );
  }

  if (editing) {
    return (
      <ArtifactEditor
        heading={<T>Edit artifact</T>}
        name={draft.name}
        content={draft.content}
        failure={failure}
        saveDisabled={!canWrite}
        onContentChange={(content) => setDraft((current) => ({ ...current, content }))}
        onSave={() => void saveEdit()}
        onCancel={cancelEditing}
        onReload={reload}
        note={
          loaded.status === "ready" &&
          summaryRevision !== null &&
          summaryRevision > loaded.artifact.revision
            ? gt`This artifact changed. Reload to see the new version.`
            : null
        }
      />
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex min-h-13 items-center gap-1 border-b border-border/60 py-1.5 pr-14 pl-1">
        <Button
          size="xs"
          variant="ghost"
          aria-label={gt`Back to artifact list`}
          onClick={backToList}
        >
          <ArrowLeftIcon />
        </Button>
        <span className="min-w-0 flex-1 truncate font-medium text-foreground text-xs">
          {selected}
        </span>
        {loaded.status === "ready" ? (
          <Badge size="sm" variant="outline">
            {gt`rev ${{ revision: loaded.artifact.revision }}`}
          </Badge>
        ) : null}
        <Button
          size="xs"
          variant="ghost"
          disabled={!canWrite || loaded.status !== "ready"}
          onClick={startEditing}
        >
          <PencilIcon />
          <T>Edit</T>
        </Button>
        <Button
          size="xs"
          variant="ghost"
          aria-label={gt`Delete artifact`}
          disabled={!canDelete}
          onClick={() => setConfirmingDelete(true)}
        >
          <Trash2Icon />
        </Button>
      </div>
      {confirmingDelete ? (
        <div className="flex flex-wrap items-center gap-2 border-b border-border/60 px-3 py-2">
          <p className="min-w-0 flex-1 text-foreground text-xs">
            <T>Delete artifact?</T>
          </p>
          <Button size="xs" variant="ghost" onClick={() => setConfirmingDelete(false)}>
            <T>Cancel</T>
          </Button>
          <Button size="xs" variant="destructive" onClick={() => void confirmDelete()}>
            <T>Delete</T>
          </Button>
        </div>
      ) : null}
      {failure !== null ? (
        <div className="flex flex-wrap items-center gap-2 border-b border-border/60 px-3 py-2">
          <p className="min-w-0 flex-1 text-destructive text-xs">{failure}</p>
          <Button size="xs" variant="outline" onClick={reload}>
            <T>Reload</T>
          </Button>
        </div>
      ) : null}
      {loaded.status === "loading" ? (
        <div className="flex items-center gap-2 px-3 py-4 text-muted-foreground text-xs">
          <Spinner size="sm" />
          <T>Loading</T>
        </div>
      ) : loaded.status === "error" ? (
        <div className="flex flex-wrap items-center gap-2 px-3 py-4">
          <p className="min-w-0 flex-1 text-destructive text-xs">{loaded.message}</p>
          <Button size="xs" variant="outline" onClick={reload}>
            <T>Reload</T>
          </Button>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col">
          <ArtifactKanbanLinks
            environmentId={environmentId}
            suite={suite}
            artifactName={loaded.artifact.name}
          />
          <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
            <ChatMarkdown
              key={`${loaded.artifact.name}:${loaded.artifact.revision}`}
              text={loaded.artifact.content}
              cwd={undefined}
            />
          </div>
        </div>
      )}
    </div>
  );
}

function ArtifactEditor({
  heading,
  name,
  content,
  failure,
  saveDisabled,
  onNameChange,
  onContentChange,
  onSave,
  onCancel,
  onReload,
  note,
}: {
  readonly heading: ReactNode;
  readonly name: string;
  readonly content: string;
  readonly failure: string | null;
  readonly saveDisabled: boolean;
  readonly onNameChange?: (name: string) => void;
  readonly onContentChange: (content: string) => void;
  readonly onSave: () => void;
  readonly onCancel: () => void;
  readonly onReload?: (() => void) | undefined;
  readonly note?: string | null | undefined;
}) {
  const gt = useGT();
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex min-h-13 items-center gap-2 border-b border-border/60 py-2 pr-14 pl-3">
        <span className="min-w-0 flex-1 truncate font-medium text-foreground text-xs">
          {heading}
        </span>
        <Button size="xs" variant="ghost" onClick={onCancel}>
          <T>Cancel</T>
        </Button>
        <Button size="xs" disabled={saveDisabled} onClick={onSave}>
          <T>Save</T>
        </Button>
      </div>
      {onNameChange ? (
        <div className="border-b border-border/60 px-3 py-2">
          <Input
            value={name}
            maxLength={SUITE_ARTIFACT_NAME_MAX_LENGTH}
            aria-label={gt`Artifact name`}
            placeholder={gt`Artifact name`}
            onChange={(event) => onNameChange(event.target.value)}
          />
        </div>
      ) : null}
      <textarea
        value={content}
        aria-label={gt`Artifact content`}
        maxLength={SUITE_ARTIFACT_CONTENT_MAX_LENGTH}
        className="min-h-0 flex-1 resize-none bg-transparent p-3 font-mono text-xs text-foreground outline-none"
        onChange={(event) => onContentChange(event.target.value)}
      />
      {note ? (
        <p className="border-b border-border/60 px-3 py-2 text-muted-foreground text-xs">{note}</p>
      ) : null}
      {failure !== null ? (
        <div className="flex flex-wrap items-center gap-2 px-3 py-2">
          <p className="min-w-0 flex-1 text-destructive text-xs">{failure}</p>
          {onReload ? (
            <Button size="xs" variant="outline" onClick={onReload}>
              <T>Reload</T>
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
