import { scopeThreadRef } from "@kcode/client-runtime/environment";
import { thrownErrorMessage } from "@kcode/client-runtime/errors";
import {
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@kcode/client-runtime/state/runtime";
import type { EnvironmentId, SuiteMemoryEntry, SuiteMemoryOrigin } from "@kcode/contracts";
import { T, useGT, useMessages, type Msg } from "gt-react";
import { PencilIcon, Trash2Icon, Undo2Icon } from "lucide-react";
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";

import { useQuietThreadShell } from "../../state/entities";
import { Knowledge } from "./KnowledgeSlots";
import { MemoryKindBadge, MemoryOriginBadge } from "./memoryBadges";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { SuiteListFilter, SuiteListMore } from "../suites/SuiteListMore";
import { SuitePanelHeader } from "../suites/SuitePanelHeader";

const PROPOSAL_KEY_SUFFIX = "-proposal";
const PREVIEW_TEXT_LIMIT = 280;
const WHITESPACE = /\s/;

function isWhitespace(character: string | undefined): boolean {
  return character === undefined || WHITESPACE.test(character);
}

function findCodeSpanClose(text: string, open: number): number {
  const close = text.indexOf("`", open + 1);
  return close === open + 1 ? -1 : close;
}

function findBoldClose(text: string, contentStart: number): number {
  let index = contentStart;
  while (index < text.length - 1) {
    if (text[index] === "`") {
      let runEnd = index + 1;
      while (text[runEnd] === "`") runEnd += 1;
      if (runEnd - index > 1) {
        index = runEnd;
        continue;
      }
      const close = findCodeSpanClose(text, index);
      if (close !== -1) {
        index = close + 1;
        continue;
      }
    }
    if (text[index] === "*" && text[index + 1] === "*") {
      if (index > contentStart && !isWhitespace(text[index - 1])) return index;
      index += 2;
      continue;
    }
    index += 1;
  }
  return -1;
}

function findDanglingMarker(
  text: string,
): { readonly index: number; readonly length: number } | null {
  let index = 0;
  while (index < text.length) {
    if (text[index] === "`") {
      let runEnd = index + 1;
      while (text[runEnd] === "`") runEnd += 1;
      if (runEnd - index > 1) {
        index = runEnd;
        continue;
      }
      const close = findCodeSpanClose(text, index);
      if (close === -1) return { index, length: 1 };
      index = close + 1;
      continue;
    }
    if (text[index] === "*" && text[index + 1] === "*") {
      const after = text[index + 2];
      if (after !== undefined && isWhitespace(after)) {
        index += 1;
        continue;
      }
      const close = findBoldClose(text, index + 2);
      if (close === -1) return { index, length: 2 };
      index = close + 2;
      continue;
    }
    index += 1;
  }
  return null;
}

function clampPreview(text: string, limit = PREVIEW_TEXT_LIMIT): string {
  let cut = Math.min(limit, text.length);
  if (cut > 0 && cut < text.length) {
    const previous = text.charCodeAt(cut - 1);
    const next = text.charCodeAt(cut);
    if (previous >= 0xd800 && previous <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
      cut -= 1;
    }
  }
  let wordStart = cut;
  while (wordStart > 0 && !isWhitespace(text[wordStart - 1])) wordStart -= 1;
  if (wordStart > 1) cut = wordStart - 1;

  let preview = text.slice(0, cut).trimEnd();
  for (;;) {
    const dangling = findDanglingMarker(preview);
    if (dangling === null) break;
    preview =
      `${preview.slice(0, dangling.index)}${preview.slice(dangling.index + dangling.length)}`.trimEnd();
  }
  return `${preview}…`;
}

/** The first page the Memories tab asks for, and how many more each later request adds. */
const INITIAL_PAGE_SIZE = 10;
const NEXT_PAGE_SIZE = 20;
/** Typing pauses this long before the filter becomes a server query. */
const FILTER_DEBOUNCE_MS = 200;

export interface KnowledgeMemoriesSource {
  readonly environmentId: EnvironmentId;
  readonly scopeKey: string;
  readonly memoryVersion: string | number;
  readonly filterPlaceholder: string;
  readonly emptyText: ReactNode;
  readonly errorText: ReactNode;
  readonly originLabels: Record<SuiteMemoryOrigin, string | Msg>;
  readonly helperText?: ReactNode;
  readonly footer?: ReactNode;
  readonly canCorrect: boolean;
  readonly canUndo: boolean;
  readonly canForget: boolean;
  readonly loadMemories: (input: {
    readonly limit: number;
    readonly offset?: number;
    readonly query?: string;
  }) => Promise<
    AtomCommandResult<
      {
        readonly entries: ReadonlyArray<SuiteMemoryEntry>;
        readonly total?: number;
        readonly hasMore?: boolean;
      },
      unknown
    >
  >;
  readonly writeMemory: (input: {
    readonly key: string;
    readonly text: string;
    readonly kind: SuiteMemoryEntry["kind"];
  }) => Promise<AtomCommandResult<unknown, unknown>>;
  readonly forgetMemory: (input: {
    readonly key: string;
  }) => Promise<AtomCommandResult<unknown, unknown>>;
  readonly undoMemory: (input: {
    readonly key: string;
  }) => Promise<AtomCommandResult<unknown, unknown>>;
}

type MemoryPagesState =
  | { readonly status: "loading" }
  | { readonly status: "error" }
  | {
      readonly status: "ready";
      readonly entries: ReadonlyArray<SuiteMemoryEntry>;
      readonly total: number;
      readonly hasMore: boolean;
    };

function dedupeByKey(entries: ReadonlyArray<SuiteMemoryEntry>): ReadonlyArray<SuiteMemoryEntry> {
  const seen = new Set<string>();
  const unique: Array<SuiteMemoryEntry> = [];
  for (const entry of entries) {
    if (seen.has(entry.key)) continue;
    seen.add(entry.key);
    unique.push(entry);
  }
  return unique;
}

function useKnowledgeMemoryPages(
  environmentId: EnvironmentId,
  scopeKey: string,
  memoryVersion: string | number,
  filter: string,
  loadMemories: KnowledgeMemoriesSource["loadMemories"],
): {
  readonly state: MemoryPagesState;
  readonly loadingMore: boolean;
  readonly loadMore: () => void;
  readonly reload: () => void;
} {
  const [state, setState] = useState<MemoryPagesState>({ status: "loading" });
  const [loadingMore, setLoadingMore] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [query, setQuery] = useState(filter.trim());
  const requestSequence = useRef(0);
  const loadedCount = useRef(0);
  const loadingMoreRef = useRef(false);
  const queryRef = useRef(query);

  // oxlint-disable-next-line kcode/no-unreasoned-state-sync -- waits for a pause in typing, then turns the filter into a server query that starts at the first page
  useEffect(() => {
    const next = filter.trim();
    const timer = window.setTimeout(() => {
      if (queryRef.current === next) return;
      queryRef.current = next;
      loadedCount.current = 0;
      setQuery(next);
    }, FILTER_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [filter]);

  // oxlint-disable-next-line kcode/no-unreasoned-state-sync -- reads the scope's memories from the server, and again whenever its version, the filter, or an explicit reload changes
  useEffect(() => {
    const requestId = ++requestSequence.current;
    const limit = Math.max(loadedCount.current, INITIAL_PAGE_SIZE);
    void loadMemories({
      limit,
      ...(query.length === 0 ? {} : { query }),
    }).then((result) => {
      if (requestId !== requestSequence.current) return;
      loadingMoreRef.current = false;
      setLoadingMore(false);
      if (result._tag === "Failure") {
        loadedCount.current = 0;
        setState({ status: "error" });
        return;
      }
      const entries = dedupeByKey(result.value.entries);
      loadedCount.current = entries.length;
      setState({
        status: "ready",
        entries,
        total: result.value.total ?? entries.length,
        hasMore: result.value.hasMore ?? false,
      });
    });
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- a changed scope version, filter, or explicit reload re-reads the list, and the loaded count is read from its ref so loading another page does not restart the request
  }, [environmentId, loadMemories, memoryVersion, query, reloadNonce, scopeKey]);

  const loadMore = () => {
    if (state.status !== "ready" || !state.hasMore || loadingMoreRef.current) return;
    const requestId = ++requestSequence.current;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    const offset = state.entries.length;
    void loadMemories({
      limit: NEXT_PAGE_SIZE,
      offset,
      ...(query.length === 0 ? {} : { query }),
    }).then((result) => {
      if (requestId !== requestSequence.current) return;
      loadingMoreRef.current = false;
      setLoadingMore(false);
      if (result._tag === "Failure") return;
      const entries = dedupeByKey([...state.entries, ...result.value.entries]);
      loadedCount.current = entries.length;
      setState({
        status: "ready",
        entries,
        total: result.value.total ?? entries.length,
        hasMore: result.value.hasMore ?? false,
      });
    });
  };

  return {
    state,
    loadingMore,
    loadMore,
    reload: () => setReloadNonce((nonce) => nonce + 1),
  };
}

export function MemoriesPanel({ source }: { readonly source: KnowledgeMemoriesSource }) {
  const gt = useGT();
  const m = useMessages();
  const [filter, setFilter] = useState("");
  const memories = useKnowledgeMemoryPages(
    source.environmentId,
    source.scopeKey,
    source.memoryVersion,
    filter,
    source.loadMemories,
  );
  const environmentId = source.environmentId;

  const correct = async (entry: SuiteMemoryEntry, text: string): Promise<boolean> => {
    const result = await source.writeMemory({ key: entry.key, text, kind: entry.kind });
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Couldn't save that correction.`,
        description:
          thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again in a moment.`,
      });
      return false;
    }
    memories.reload();
    return true;
  };

  const undo = async (key: string) => {
    const result = await source.undoMemory({ key });
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Couldn't undo that change.`,
        description:
          thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again in a moment.`,
      });
      return;
    }
    memories.reload();
  };

  const forget = async (key: string): Promise<boolean> => {
    const result = await source.forgetMemory({ key });
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Couldn't forget that memory.`,
        description:
          thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again in a moment.`,
      });
      return false;
    }
    memories.reload();
    return true;
  };

  if (
    memories.state.status === "loading" ||
    memories.state.status === "error" ||
    memories.state.entries.length === 0
  ) {
    const filtering = filter.trim().length > 0;
    return (
      <div className="@container/memories flex min-h-0 flex-1 flex-col">
        <SuitePanelHeader title={<T>Memories</T>} />
        <div className="mx-auto flex w-full max-w-3xl flex-col">
          {source.helperText}
          <SuiteListFilter
            value={filter}
            onValueChange={setFilter}
            placeholder={source.filterPlaceholder}
          />
          <p className="px-3 py-4 text-muted-foreground text-xs">
            {memories.state.status === "loading" ? (
              <T>Loading</T>
            ) : memories.state.status === "error" ? (
              source.errorText
            ) : filtering ? (
              <T>No matches</T>
            ) : (
              source.emptyText
            )}
          </p>
          {source.footer}
        </div>
      </div>
    );
  }

  return (
    <div className="@container/memories flex min-h-0 flex-1 flex-col">
      <SuitePanelHeader title={<T>Memories</T>} />
      <div className="mx-auto flex w-full max-w-3xl flex-col">
        {source.helperText}
        <SuiteListFilter
          value={filter}
          onValueChange={setFilter}
          placeholder={source.filterPlaceholder}
        />
      </div>
      {/* oxlint-disable-next-line kcode/require-centered-scroll-gutter -- the gutter is only needed when the panel is wide enough to center the column beside the pane */}
      <div className="@min-[48rem]/memories:scrollbar-gutter-both flex min-h-0 flex-1 flex-col overflow-y-auto">
        <div className="mx-auto flex w-full max-w-3xl flex-1 flex-col">
          <ul className="flex flex-col divide-y divide-border/50">
            {memories.state.entries.map((entry) => (
              <MemoryRow
                key={entry.key}
                entry={entry}
                environmentId={environmentId}
                originLabels={source.originLabels}
                filterActive={filter.trim().length > 0}
                canCorrect={source.canCorrect}
                canUndo={source.canUndo}
                canForget={source.canForget}
                onCorrect={correct}
                onUndo={(key) => void undo(key)}
                onForget={forget}
              />
            ))}
          </ul>
          <SuiteListMore
            hasMore={memories.state.hasMore}
            loading={memories.loadingMore}
            onLoadMore={memories.loadMore}
          />
          {source.footer}
        </div>
      </div>
    </div>
  );
}

function MemoryRow({
  entry,
  environmentId,
  originLabels,
  filterActive,
  canCorrect,
  canUndo,
  canForget,
  onCorrect,
  onUndo,
  onForget,
}: {
  readonly entry: SuiteMemoryEntry;
  readonly environmentId: EnvironmentId;
  readonly originLabels: Record<SuiteMemoryOrigin, string | Msg>;
  readonly filterActive: boolean;
  readonly canCorrect: boolean;
  readonly canUndo: boolean;
  readonly canForget: boolean;
  readonly onCorrect: (entry: SuiteMemoryEntry, text: string) => Promise<boolean>;
  readonly onUndo: (key: string) => void;
  readonly onForget: (key: string) => Promise<boolean>;
}) {
  const gt = useGT();
  const [correcting, setCorrecting] = useState(false);
  const [correction, setCorrection] = useState("");
  const [saving, setSaving] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const returnFocusToCorrect = useRef(false);
  const origin = entry.origin ?? (entry.kind === "preference" ? "owner" : "coordinator");
  const authorRef =
    origin === "owner" || entry.updatedByThreadId === undefined || entry.updatedByThreadId === null
      ? null
      : scopeThreadRef(environmentId, entry.updatedByThreadId);
  const authorShell = useQuietThreadShell(authorRef);
  const author = authorShell?.title.trim() ?? null;
  const isLong = entry.text.length > PREVIEW_TEXT_LIMIT;
  const showExpandToggle = isLong && !filterActive;
  const clamped = showExpandToggle && !expanded;
  const shownText = clamped ? clampPreview(entry.text) : entry.text;

  const startCorrecting = () => {
    setCorrection(entry.text);
    setCorrecting(true);
  };

  const cancelCorrection = () => {
    returnFocusToCorrect.current = true;
    setCorrecting(false);
    setCorrection("");
  };

  const saveCorrection = async () => {
    setSaving(true);
    const saved = await onCorrect(entry, correction.trim());
    setSaving(false);
    if (!saved) return;
    returnFocusToCorrect.current = true;
    setCorrecting(false);
    setCorrection("");
  };

  const correctButtonRef = (node: HTMLButtonElement | null) => {
    if (node === null || !returnFocusToCorrect.current) return;
    returnFocusToCorrect.current = false;
    node.focus();
  };

  const onCorrectionKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      cancelCorrection();
      return;
    }
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      if (saving || correction.trim().length === 0 || !canCorrect) return;
      void saveCorrection();
    }
  };

  return (
    <Knowledge.Card>
      <Knowledge.CardHeader>
        <Knowledge.Key value={entry.key} className="min-w-0 flex-1" />
        {correcting ? null : (
          <Knowledge.CardActions>
            {entry.versions === undefined || entry.versions <= 0 ? null : (
              <Button
                size="xs"
                variant="ghost"
                aria-label={gt`Undo ${{ key: entry.key }}`}
                disabled={!canUndo}
                onClick={() => onUndo(entry.key)}
              >
                <Undo2Icon />
              </Button>
            )}
            <Button
              ref={correctButtonRef}
              size="xs"
              variant="ghost"
              aria-label={gt`Correct ${{ key: entry.key }}`}
              disabled={!canCorrect}
              onClick={startCorrecting}
            >
              <PencilIcon />
            </Button>
            <Button
              size="xs"
              variant="ghost"
              aria-label={gt`Forget ${{ key: entry.key }}`}
              disabled={!canForget}
              onClick={() => void onForget(entry.key)}
            >
              <Trash2Icon />
            </Button>
          </Knowledge.CardActions>
        )}
      </Knowledge.CardHeader>
      {correcting ? (
        <div className="flex flex-col gap-2">
          <Textarea
            size="sm"
            rows={3}
            autoFocus
            value={correction}
            aria-label={gt`Correction for ${{ key: entry.key }}`}
            onChange={(event) => setCorrection(event.target.value)}
            onKeyDown={onCorrectionKeyDown}
          />
          <div className="flex items-center justify-end gap-1">
            <Button size="micro" variant="ghost" onClick={cancelCorrection}>
              <T>Cancel</T>
            </Button>
            <Button
              size="micro"
              disabled={saving || correction.trim().length === 0 || !canCorrect}
              onClick={() => void saveCorrection()}
            >
              <T>Save</T>
            </Button>
          </div>
        </div>
      ) : (
        <>
          <div className="flex min-w-0 flex-col items-start gap-1">
            <Knowledge.Prose text={shownText} className="min-w-0 self-stretch" />
            {showExpandToggle ? (
              <Button
                size="micro"
                variant="link"
                className="-ms-1.5"
                aria-expanded={expanded}
                onClick={() => setExpanded((current) => !current)}
              >
                {expanded ? <T>Show less</T> : <T>Show more</T>}
              </Button>
            ) : null}
          </div>
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              <MemoryOriginBadge origin={origin} label={originLabels[origin]} />
              <MemoryKindBadge kind={entry.kind} />
              {entry.key.endsWith(PROPOSAL_KEY_SUFFIX) ? (
                <Badge size="sm" variant="warning">
                  <T>Proposal</T>
                </Badge>
              ) : null}
            </div>
            <Knowledge.Meta className="max-w-full flex-wrap">
              {author === null || author.length === 0 ? null : (
                <SharedTooltipTrigger render={<span className="min-w-0 truncate" />} label={author}>
                  {author}
                </SharedTooltipTrigger>
              )}
              <Knowledge.Time timestamp={entry.updatedAt} />
            </Knowledge.Meta>
          </div>
        </>
      )}
    </Knowledge.Card>
  );
}
