import { thrownErrorMessage } from "@kcode/client-runtime/errors";
import type { ScopedSuite } from "@kcode/client-runtime/state/suites";
import { squashAtomCommandFailure } from "@kcode/client-runtime/state/runtime";
import {
  KANBAN_CARD_STATUSES,
  KANBAN_COMMENT_MAX_LENGTH,
  KANBAN_DESCRIPTION_MAX_LENGTH,
  KANBAN_TITLE_MAX_LENGTH,
  type EnvironmentId,
  type KanbanCardStatus,
} from "@kcode/contracts";
import { useAtomValue } from "@effect/atom-react";
import { T, useGT, useMessages } from "gt-react";
import { LinkIcon, PencilIcon, XIcon } from "lucide-react";
import { useRef, useState } from "react";

import { formatRelativeTimeLabel } from "~/timestampFormat";
import { suiteCommands } from "../../../state/suites";
import { useAtomCommand } from "../../../state/use-atom-command";
import ChatMarkdown from "../../ChatMarkdown";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../../ui/menu";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";
import { Sheet, SheetHeader, SheetPopup, SheetTitle } from "../../ui/sheet";
import { Spinner } from "../../ui/spinner";
import { Textarea } from "../../ui/textarea";
import { toastManager } from "../../ui/toast";
import { KANBAN_AUTHOR_LABELS, KANBAN_STATUS_LABELS } from "./kanbanLabels";
import { canNudgeKanbanCard, type KanbanNudgeController } from "./useKanbanNudge";
import { useKanbanCard } from "./useSuiteKanban";

export function KanbanCardSheet({
  environmentId,
  suite,
  cardRef,
  nudge,
  onClose,
  onChanged,
  onOpenArtifact,
}: {
  readonly environmentId: EnvironmentId;
  readonly suite: ScopedSuite;
  readonly cardRef: string;
  readonly nudge: KanbanNudgeController;
  readonly onClose: () => void;
  readonly onChanged: () => void;
  readonly onOpenArtifact: (name: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { state, reload } = useKanbanCard(environmentId, suite, cardRef);
  const updateCard = useAtomCommand(suiteCommands.kanbanUpdateCard, { reportFailure: false });
  const addComment = useAtomCommand(suiteCommands.kanbanAddComment, { reportFailure: false });
  const setArtifactLink = useAtomCommand(suiteCommands.kanbanSetArtifactLink, {
    reportFailure: false,
  });
  const canUpdate = useAtomValue(suiteCommands.kanbanUpdateCard.permissionAtom(environmentId));
  const canComment = useAtomValue(suiteCommands.kanbanAddComment.permissionAtom(environmentId));
  const canLink = useAtomValue(suiteCommands.kanbanSetArtifactLink.permissionAtom(environmentId));
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [editingDescription, setEditingDescription] = useState(false);
  const [descriptionDraft, setDescriptionDraft] = useState("");
  const [commentDraft, setCommentDraft] = useState("");
  const [posting, setPosting] = useState(false);
  const cancelTitleOnBlur = useRef(false);

  const fail = (title: string, result: Parameters<typeof squashAtomCommandFailure>[0]) => {
    toastManager.add({
      type: "error",
      title,
      description:
        thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again in a moment.`,
    });
  };

  const changed = () => {
    reload();
    onChanged();
  };

  const saveTitle = async (raw: string) => {
    if (state.status !== "ready") return;
    setEditingTitle(false);
    const title = raw.trim();
    if (title.length === 0 || title === state.card.title) return;
    const result = await updateCard({
      environmentId,
      input: { suiteId: suite.id, card: state.card.id, title },
    });
    if (result._tag === "Failure") {
      fail(gt`Couldn't save this card's title.`, result);
      return;
    }
    changed();
  };

  const saveDescription = async () => {
    if (state.status !== "ready") return;
    setEditingDescription(false);
    if (descriptionDraft === state.card.description) return;
    const result = await updateCard({
      environmentId,
      input: { suiteId: suite.id, card: state.card.id, description: descriptionDraft },
    });
    if (result._tag === "Failure") {
      fail(gt`Couldn't save this card's description.`, result);
      return;
    }
    changed();
  };

  const setStatus = async (status: KanbanCardStatus) => {
    if (state.status !== "ready" || status === state.card.status) return;
    const result = await updateCard({
      environmentId,
      input: { suiteId: suite.id, card: state.card.id, status },
    });
    if (result._tag === "Failure") {
      fail(gt`Couldn't move this card.`, result);
      return;
    }
    changed();
  };

  const setArchived = async (archived: boolean) => {
    if (state.status !== "ready") return;
    const result = await updateCard({
      environmentId,
      input: { suiteId: suite.id, card: state.card.id, archived },
    });
    if (result._tag === "Failure") {
      fail(gt`Couldn't update this card.`, result);
      return;
    }
    changed();
  };

  const setLinked = async (artifact: string, linked: boolean) => {
    if (state.status !== "ready") return;
    const result = await setArtifactLink({
      environmentId,
      input: { suiteId: suite.id, card: state.card.id, artifact, linked },
    });
    if (result._tag === "Failure") {
      fail(gt`Couldn't update this card's artifacts.`, result);
      return;
    }
    changed();
  };

  const postComment = async () => {
    if (state.status !== "ready" || posting || commentDraft.trim().length === 0) return;
    setPosting(true);
    const result = await addComment({
      environmentId,
      input: { suiteId: suite.id, card: state.card.id, body: commentDraft.trim() },
    });
    setPosting(false);
    if (result._tag === "Failure") {
      fail(gt`Couldn't post this comment.`, result);
      return;
    }
    setCommentDraft("");
    changed();
  };

  const card = state.status === "ready" ? state.card : null;
  const unlinkedArtifacts =
    card === null
      ? []
      : suite.artifacts
          .map((artifact) => artifact.name)
          .filter((name) => !card.artifacts.includes(name));
  const comments = card === null ? [] : card.comments;

  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <SheetPopup side="right">
        <SheetHeader className="sr-only">
          <SheetTitle>{card?.title ?? cardRef}</SheetTitle>
        </SheetHeader>
        {state.status === "error" ? (
          <div className="flex flex-col items-center justify-center gap-3 p-6 text-center">
            <p className="text-foreground text-sm">
              <T>This card was not found.</T>
            </p>
            <Button variant="outline" onClick={onClose}>
              <T>Close</T>
            </Button>
          </div>
        ) : state.status !== "ready" || card === null ? (
          <div className="flex items-center gap-2 p-6 text-muted-foreground text-xs" aria-busy>
            <Spinner size="sm" />
            <T>Loading</T>
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col">
            <div className="flex flex-wrap items-center gap-2 border-b border-border/60 py-3 ps-4 pe-14">
              <Badge size="sm" variant="outline">
                {card.cardKey}
              </Badge>
              <Select
                value={card.status}
                disabled={!canUpdate}
                onValueChange={(value: KanbanCardStatus | null) => {
                  if (value !== null) void setStatus(value);
                }}
              >
                <SelectTrigger size="sm" className="w-auto" aria-label={gt`Card status`}>
                  <SelectValue>
                    {(value: KanbanCardStatus | null) =>
                      value === null ? "" : m(KANBAN_STATUS_LABELS[value])
                    }
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup align="start" alignItemWithTrigger={false}>
                  {KANBAN_CARD_STATUSES.map((status) => (
                    <SelectItem key={status} value={status}>
                      {m(KANBAN_STATUS_LABELS[status])}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
              <span className="flex-1" />
              {canNudgeKanbanCard(card) ? (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={!nudge.canNudge || nudge.pendingCardIds.has(card.id)}
                  aria-busy={nudge.pendingCardIds.has(card.id)}
                  onClick={() => void nudge.nudge(card)}
                >
                  {nudge.pendingCardIds.has(card.id) ? <Spinner size="xs" aria-hidden /> : null}
                  <T>Nudge</T>
                </Button>
              ) : null}
              <Button
                size="xs"
                variant="outline"
                disabled={!canUpdate}
                onClick={() => void setArchived(card.archivedAt === null)}
              >
                {card.archivedAt === null ? <T>Archive</T> : <T>Restore</T>}
              </Button>
            </div>

            <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-4 py-4">
              {editingTitle ? (
                <div className="pe-14">
                  <Input
                    value={titleDraft}
                    maxLength={KANBAN_TITLE_MAX_LENGTH}
                    autoFocus
                    aria-label={gt`Card title`}
                    onChange={(event) => setTitleDraft(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") void saveTitle(titleDraft);
                      if (event.key === "Escape") {
                        cancelTitleOnBlur.current = true;
                        setEditingTitle(false);
                      }
                    }}
                    onBlur={() => {
                      if (cancelTitleOnBlur.current) {
                        cancelTitleOnBlur.current = false;
                        return;
                      }
                      void saveTitle(titleDraft);
                    }}
                  />
                </div>
              ) : (
                <button
                  type="button"
                  disabled={!canUpdate}
                  className="cursor-pointer rounded-md pe-14 text-left font-semibold text-foreground text-base leading-snug outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-default"
                  onClick={() => {
                    setTitleDraft(card.title);
                    setEditingTitle(true);
                  }}
                >
                  {card.title}
                </button>
              )}

              <section className="flex flex-col gap-1.5">
                <div className="flex items-center gap-2">
                  <h3 className="flex-1 font-medium text-foreground text-xs">
                    <T>Description</T>
                  </h3>
                  {!editingDescription && card.description.length > 0 ? (
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={!canUpdate}
                      onClick={() => {
                        setDescriptionDraft(card.description);
                        setEditingDescription(true);
                      }}
                    >
                      <PencilIcon />
                      <T>Edit</T>
                    </Button>
                  ) : null}
                </div>
                {editingDescription ? (
                  <div className="flex flex-col gap-2">
                    <Textarea
                      value={descriptionDraft}
                      maxLength={KANBAN_DESCRIPTION_MAX_LENGTH}
                      rows={6}
                      autoFocus
                      aria-label={gt`Card description`}
                      onChange={(event) => setDescriptionDraft(event.target.value)}
                    />
                    <div className="flex gap-2">
                      <Button
                        size="xs"
                        disabled={!canUpdate}
                        onClick={() => void saveDescription()}
                      >
                        <T>Save</T>
                      </Button>
                      <Button
                        size="xs"
                        variant="outline"
                        onClick={() => setEditingDescription(false)}
                      >
                        <T>Cancel</T>
                      </Button>
                    </div>
                  </div>
                ) : card.description.length > 0 ? (
                  <ChatMarkdown text={card.description} cwd={undefined} />
                ) : (
                  <button
                    type="button"
                    disabled={!canUpdate}
                    className="cursor-pointer rounded-md text-left text-muted-foreground text-xs outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-default"
                    onClick={() => {
                      setDescriptionDraft("");
                      setEditingDescription(true);
                    }}
                  >
                    <T>Add a description</T>
                  </button>
                )}
              </section>

              <section className="flex flex-col gap-1.5">
                <h3 className="font-medium text-foreground text-xs">
                  <T>Linked Artifacts</T>
                </h3>
                {card.artifacts.length === 0 ? (
                  <p className="text-muted-foreground text-xs">
                    <T>No linked artifacts.</T>
                  </p>
                ) : (
                  <ul className="flex flex-col gap-0.5">
                    {card.artifacts.map((name) => (
                      <li key={name} className="flex items-center gap-1">
                        <button
                          type="button"
                          className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-foreground text-xs outline-none hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                          onClick={() => onOpenArtifact(name)}
                        >
                          <LinkIcon
                            className="size-3.5 shrink-0 text-muted-foreground"
                            aria-hidden
                          />
                          <span className="min-w-0 flex-1 truncate">{name}</span>
                        </button>
                        <Button
                          size="icon-xs"
                          variant="ghost"
                          disabled={!canLink}
                          aria-label={gt`Unlink ${{ name }}`}
                          onClick={() => void setLinked(name, false)}
                        >
                          <XIcon />
                        </Button>
                      </li>
                    ))}
                  </ul>
                )}
                <div className="flex flex-col gap-1">
                  <Menu>
                    <MenuTrigger
                      render={
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={!canLink || unlinkedArtifacts.length === 0}
                        />
                      }
                    >
                      <LinkIcon />
                      <T>Link artifact</T>
                    </MenuTrigger>
                    <MenuPopup align="start">
                      {unlinkedArtifacts.map((name) => (
                        <MenuItem
                          key={name}
                          disabled={!canLink}
                          onClick={() => void setLinked(name, true)}
                        >
                          {name}
                        </MenuItem>
                      ))}
                    </MenuPopup>
                  </Menu>
                  {suite.artifacts.length === 0 ? (
                    <p className="text-muted-foreground text-xs">
                      <T>This Suite has no artifacts yet.</T>
                    </p>
                  ) : null}
                </div>
              </section>

              <section className="flex flex-col gap-2">
                <h3 className="font-medium text-foreground text-xs">
                  <T>Comments</T>
                </h3>
                {comments.length === 0 ? (
                  <p className="text-muted-foreground text-xs">
                    <T>No comments yet.</T>
                  </p>
                ) : (
                  <ol className="flex flex-col gap-3">
                    {comments.map((comment) => (
                      <li key={comment.id} className="flex flex-col gap-1">
                        <span className="flex items-center gap-1.5">
                          <Badge
                            size="sm"
                            variant={comment.authorRole === "user" ? "default" : "secondary"}
                          >
                            {m(KANBAN_AUTHOR_LABELS[comment.authorRole])}
                          </Badge>
                          <span className="text-muted-foreground text-xs">
                            {formatRelativeTimeLabel(comment.createdAt, undefined, m)}
                          </span>
                        </span>
                        <ChatMarkdown text={comment.body} cwd={undefined} />
                      </li>
                    ))}
                  </ol>
                )}
                {card.commentCount > card.comments.length ? (
                  <p className="text-muted-foreground text-xs">
                    <T>Showing the first 500 comments</T>
                  </p>
                ) : null}
                <div className="flex flex-col gap-2 border-t border-border/60 pt-3">
                  <Textarea
                    value={commentDraft}
                    maxLength={KANBAN_COMMENT_MAX_LENGTH}
                    rows={3}
                    disabled={!canComment}
                    aria-label={gt`Add a comment`}
                    placeholder={gt`Add a comment…`}
                    onChange={(event) => setCommentDraft(event.target.value)}
                    onKeyDown={(event) => {
                      if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
                        void postComment();
                      }
                    }}
                  />
                  <div className="flex items-center gap-2">
                    <span className="flex-1 text-muted-foreground text-xs">
                      <T>Ctrl+Enter to post</T>
                    </span>
                    <Button
                      size="xs"
                      disabled={!canComment || posting || commentDraft.trim().length === 0}
                      onClick={() => void postComment()}
                    >
                      <T>Comment</T>
                    </Button>
                  </div>
                </div>
              </section>
            </div>
          </div>
        )}
      </SheetPopup>
    </Sheet>
  );
}
