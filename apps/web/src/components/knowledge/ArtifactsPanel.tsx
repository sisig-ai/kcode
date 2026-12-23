import { thrownErrorMessage } from "@kcode/client-runtime/errors";
import {
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@kcode/client-runtime/state/runtime";
import {
  SUITE_ARTIFACT_CONTENT_MAX_LENGTH,
  SUITE_ARTIFACT_NAME_MAX_LENGTH,
  type EnvironmentId,
  type SuiteArtifact,
  type SuiteArtifactSummary,
} from "@kcode/contracts";
import { msg, T, useGT, useMessages } from "gt-react";
import { ArrowLeftIcon, PencilIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { cn } from "~/lib/utils";
import { formatBytes } from "../../lib/formatBytes";
import ChatMarkdown from "../ChatMarkdown";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { SuiteListFilter } from "../suites/SuiteListMore";
import { SuitePanelHeader } from "../suites/SuitePanelHeader";
import { Knowledge } from "./KnowledgeSlots";

type ArtifactLoad =
  | { readonly status: "loading" }
  | { readonly status: "error"; readonly message: string }
  | { readonly status: "ready"; readonly artifact: SuiteArtifact };

type ArtifactDraft = {
  readonly name: string;
  readonly content: string;
};

const EMPTY_DRAFT: ArtifactDraft = { name: "", content: "" };

export interface KnowledgeArtifactsSource {
  readonly environmentId: EnvironmentId;
  readonly scopeKey: string;
  readonly artifacts: ReadonlyArray<SuiteArtifactSummary>;
  readonly emptyText: ReactNode;
  readonly selected: string | null;
  readonly onSelectedChange: (name: string | null) => void;
  readonly canWrite: boolean;
  readonly canDelete: boolean;
  readonly readArtifact: (input: {
    readonly name: string;
  }) => Promise<AtomCommandResult<SuiteArtifact, unknown>>;
  readonly writeArtifact: (input: {
    readonly name: string;
    readonly content: string;
    readonly expectedRevision?: number;
  }) => Promise<AtomCommandResult<SuiteArtifact, unknown>>;
  readonly deleteArtifact: (input: {
    readonly name: string;
  }) => Promise<AtomCommandResult<{ readonly removed: boolean }, unknown>>;
  readonly renderArtifactExtras?: (artifact: SuiteArtifact) => ReactNode;
}

export function ArtifactsPanel({ source }: { readonly source: KnowledgeArtifactsSource }) {
  const gt = useGT();
  const m = useMessages();
  const [loaded, setLoaded] = useState<ArtifactLoad>({ status: "loading" });
  const [draft, setDraft] = useState<ArtifactDraft>(EMPTY_DRAFT);
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [filter, setFilter] = useState("");
  const selected = source.selected;
  const { readArtifact, scopeKey } = source;
  const summaryName = editing ? draft.name : selected;
  const summary =
    summaryName === null || summaryName.length === 0
      ? undefined
      : source.artifacts.find((artifact) => artifact.name === summaryName);
  const summaryRevision = summary?.revision ?? null;
  const shownLoad: ArtifactLoad =
    loaded.status === "ready" && loaded.artifact.name !== selected ? { status: "loading" } : loaded;

  // oxlint-disable-next-line kcode/no-unreasoned-state-sync -- reads the open artifact from the server, and again when the snapshot reports a newer revision
  useEffect(
    () => {
      if (selected === null || editing) return;
      let cancelled = false;
      void readArtifact({ name: selected }).then((result) => {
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
    [editing, m, readArtifact, reloadNonce, scopeKey, selected, summaryRevision],
  );

  const open = (name: string) => {
    if (name === selected) return;
    setFailure(null);
    setEditing(false);
    setCreating(false);
    setDeleteTarget(null);
    source.onSelectedChange(name);
    setLoaded({ status: "loading" });
  };

  const backToList = () => {
    setFailure(null);
    setEditing(false);
    setCreating(false);
    setDeleteTarget(null);
    source.onSelectedChange(null);
  };

  const cancelCreating = () => {
    setFailure(null);
    setCreating(false);
  };

  const startCreating = () => {
    setDraft(EMPTY_DRAFT);
    setFailure(null);
    setEditing(false);
    setDeleteTarget(null);
    setCreating(true);
  };

  const startEditing = () => {
    if (loaded.status !== "ready") return;
    setDraft({ name: loaded.artifact.name, content: loaded.artifact.content });
    setFailure(null);
    setDeleteTarget(null);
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
    if (loaded.status !== "ready" || draft.name.length === 0) return;
    const result = await source.writeArtifact({
      name: draft.name,
      content: draft.content,
      expectedRevision: loaded.artifact.revision,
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
    if (source.artifacts.some((artifact) => artifact.name === name)) {
      setFailure(gt`An artifact with this name already exists.`);
      return;
    }
    const result = await source.writeArtifact({ name, content: draft.content });
    if (result._tag === "Failure") {
      setFailure(
        thrownErrorMessage(squashAtomCommandFailure(result), m) ??
          m(msg("I couldn't save that artifact.")),
      );
      return;
    }
    setFailure(null);
    setCreating(false);
    source.onSelectedChange(result.value.name);
    setLoaded({ status: "ready", artifact: result.value });
  };

  const finishDelete = useStableCallback((name: string) => {
    if (source.selected === name && !editing) {
      backToList();
    }
  });

  const confirmDelete = async () => {
    if (deleteTarget === null) return;
    const name = deleteTarget;
    setDeleting(true);
    const result = await source.deleteArtifact({ name });
    setDeleting(false);
    setDeleteTarget(null);
    if (result._tag === "Failure") {
      setFailure(
        thrownErrorMessage(squashAtomCommandFailure(result), m) ??
          m(msg("I couldn't delete that artifact.")),
      );
      return;
    }
    finishDelete(name);
  };

  const sortedArtifacts = [...source.artifacts].sort((left, right) =>
    left.updatedAt < right.updatedAt ? 1 : -1,
  );
  const normalizedFilter = filter.trim().toLowerCase();
  const visibleArtifacts =
    normalizedFilter.length === 0
      ? sortedArtifacts
      : sortedArtifacts.filter((artifact) =>
          artifact.name.toLowerCase().includes(normalizedFilter),
        );
  const listVisible = selected === null && !creating && !editing;
  const listLocked = creating || editing || deleting;
  const readerVisible = selected !== null || creating || editing;

  return (
    <div className="@container/artifacts flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="grid min-h-0 min-w-0 flex-1 grid-cols-1 @min-[760px]/artifacts:grid-cols-[17rem_minmax(0,1fr)]">
        <div
          inert={listLocked}
          className={cn(
            "flex min-h-0 min-w-0 flex-col @min-[760px]/artifacts:border-r @min-[760px]/artifacts:border-border/60",
            !listVisible && "hidden @min-[760px]/artifacts:flex",
            listLocked && "opacity-50",
          )}
        >
          <SuitePanelHeader
            title={<T>Artifacts</T>}
            count={source.artifacts.length}
            className="@min-[760px]/artifacts:pr-3"
            action={
              <Button size="xs" variant="ghost" disabled={!source.canWrite} onClick={startCreating}>
                <PlusIcon />
                <T>New artifact</T>
              </Button>
            }
          />
          {source.artifacts.length === 0 ? (
            <p className="px-3 py-4 text-muted-foreground text-xs">{source.emptyText}</p>
          ) : (
            <>
              {source.artifacts.length > 5 || filter.length > 0 ? (
                <SuiteListFilter
                  value={filter}
                  onValueChange={setFilter}
                  placeholder={gt`Filter artifacts`}
                />
              ) : null}
              {visibleArtifacts.length === 0 ? (
                <p className="px-3 py-4 text-muted-foreground text-xs">
                  <T>No matches</T>
                </p>
              ) : (
                <ul className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto p-1">
                  {visibleArtifacts.map((artifact) => (
                    <li
                      key={artifact.name}
                      className="[content-visibility:auto] [contain-intrinsic-size:auto_3rem]"
                    >
                      <SharedTooltipTrigger
                        render={
                          <Knowledge.Row
                            aria-current={selected === artifact.name ? "true" : undefined}
                            onClick={() => open(artifact.name)}
                          />
                        }
                        label={artifact.name}
                      >
                        <Knowledge.RowTitle>{artifact.name}</Knowledge.RowTitle>
                        <Knowledge.Meta>
                          <span>{gt`rev ${{ revision: artifact.revision }}`}</span>
                          <span>{formatBytes(artifact.size)}</span>
                          <Knowledge.Time timestamp={artifact.updatedAt} />
                        </Knowledge.Meta>
                      </SharedTooltipTrigger>
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
        </div>
        <div
          className={cn(
            "flex min-h-0 min-w-0 flex-col",
            !readerVisible && "hidden @min-[760px]/artifacts:flex",
          )}
        >
          {creating ? (
            <ArtifactEditor
              heading={<T>New artifact</T>}
              name={draft.name}
              content={draft.content}
              failure={failure}
              saveDisabled={!source.canWrite}
              onNameChange={(name) => setDraft((current) => ({ ...current, name }))}
              onContentChange={(content) => setDraft((current) => ({ ...current, content }))}
              onSave={() => void saveNew()}
              onCancel={cancelCreating}
            />
          ) : editing ? (
            <ArtifactEditor
              heading={
                <SharedTooltipTrigger
                  render={<span className="min-w-0 truncate" />}
                  label={draft.name}
                >
                  <T>Edit artifact</T> {draft.name}
                </SharedTooltipTrigger>
              }
              name={draft.name}
              content={draft.content}
              failure={failure}
              saveDisabled={!source.canWrite}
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
          ) : selected === null ? (
            <Knowledge.Note className="flex-1 justify-center">
              <T>Select an artifact</T>
            </Knowledge.Note>
          ) : (
            <div className="flex min-h-0 min-w-0 flex-1 flex-col">
              <div className="flex min-h-13 shrink-0 items-center gap-1 border-b border-border/60 py-1.5 pr-14 pl-1 @min-[760px]/artifacts:pl-3">
                <Button
                  size="xs"
                  variant="ghost"
                  aria-label={gt`Back to artifact list`}
                  className="@min-[760px]/artifacts:hidden"
                  onClick={backToList}
                >
                  <ArrowLeftIcon />
                </Button>
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <SharedTooltipTrigger render={<Knowledge.RowTitle />} label={selected}>
                    {selected}
                  </SharedTooltipTrigger>
                  {shownLoad.status === "ready" ? (
                    <Knowledge.Meta>
                      <span>{gt`rev ${{ revision: shownLoad.artifact.revision }}`}</span>
                      <span>{formatBytes(shownLoad.artifact.size)}</span>
                      <Knowledge.Time timestamp={shownLoad.artifact.updatedAt} />
                    </Knowledge.Meta>
                  ) : null}
                </div>
                <div className="flex shrink-0 items-center gap-0.5">
                  <SharedTooltipTrigger
                    render={
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        aria-label={gt`Edit`}
                        disabled={!source.canWrite || shownLoad.status !== "ready" || deleting}
                        onClick={startEditing}
                      />
                    }
                    label={gt`Edit`}
                  >
                    <PencilIcon />
                  </SharedTooltipTrigger>
                  <SharedTooltipTrigger
                    render={
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        aria-label={gt`Delete artifact`}
                        disabled={!source.canDelete || deleting}
                        onClick={() => setDeleteTarget(selected)}
                      />
                    }
                    label={gt`Delete artifact`}
                  >
                    <Trash2Icon />
                  </SharedTooltipTrigger>
                </div>
              </div>
              {deleteTarget === selected ? (
                <div className="flex flex-wrap items-center gap-2 border-b border-border/60 px-3 py-2">
                  <p className="min-w-0 flex-1 text-foreground text-xs">
                    <T>Delete artifact?</T>
                  </p>
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={deleting}
                    onClick={() => setDeleteTarget(null)}
                  >
                    <T>Cancel</T>
                  </Button>
                  <Button
                    size="xs"
                    variant="destructive"
                    disabled={deleting}
                    onClick={() => void confirmDelete()}
                  >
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
              {shownLoad.status === "loading" ? (
                <div className="flex items-center gap-2 px-3 py-4 text-muted-foreground text-xs">
                  <Spinner size="sm" />
                  <T>Loading</T>
                </div>
              ) : shownLoad.status === "error" ? (
                <div className="flex flex-wrap items-center gap-2 px-3 py-4">
                  <p className="min-w-0 flex-1 text-destructive text-xs">{shownLoad.message}</p>
                  <Button size="xs" variant="outline" onClick={reload}>
                    <T>Reload</T>
                  </Button>
                </div>
              ) : (
                <div className="flex min-h-0 flex-1 flex-col">
                  {source.renderArtifactExtras?.(shownLoad.artifact)}
                  <div className="min-h-0 flex-1 overflow-y-auto scrollbar-gutter-both px-4 py-4">
                    <ChatMarkdown
                      key={`${shownLoad.artifact.name}:${shownLoad.artifact.revision}`}
                      text={shownLoad.artifact.content}
                      cwd={undefined}
                      className="knowledge-prose mx-auto max-w-[72ch]"
                    />
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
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
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex min-h-13 shrink-0 items-center gap-2 border-b border-border/60 py-2 pr-14 pl-3">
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
