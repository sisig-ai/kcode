import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@kcode/contracts";
import { MAESTRO_PROJECT_ID } from "@kcode/contracts";
import { scopedThreadKey } from "@kcode/client-runtime/environment";
import { useNavigate } from "@tanstack/react-router";
import { ArrowUpRightIcon, CornerDownRightIcon } from "lucide-react";
import { memo, useMemo, useState } from "react";

import { Button } from "../ui/button";
import { Dialog, DialogPanel, DialogPopup, DialogTitle, DialogHeader } from "../ui/dialog";
import { Input } from "../ui/input";
import { useThreadSearch } from "~/state/queries";
import { useThreadShells } from "~/state/entities";
import { buildThreadRouteParams } from "~/threadRoutes";
import { cn } from "~/lib/utils";
import {
  buildMaestroThreadFinderRows,
  composeMaestroSteerMessage,
  type MaestroThreadFinderRow,
} from "./maestro.logic";

/**
 * The finder's list, without the dialog: same rows everywhere, and the search
 * box only feeds a pure filter so the shape stays testable.
 */
export const MaestroThreadFinderRows = memo(function MaestroThreadFinderRows({
  rows,
  isSearching,
  query,
  steeringThreadKey,
  onOpen,
  onStartSteer,
  onCancelSteer,
  onSteer,
}: {
  readonly rows: ReadonlyArray<MaestroThreadFinderRow>;
  readonly isSearching: boolean;
  readonly query: string;
  readonly steeringThreadKey: string | null;
  readonly onOpen: (ref: ScopedThreadRef) => void;
  readonly onStartSteer: (ref: ScopedThreadRef) => void;
  readonly onCancelSteer: () => void;
  readonly onSteer: (row: MaestroThreadFinderRow, message: string) => void;
}) {
  if (rows.length === 0) {
    return (
      <p className="px-3 py-6 text-center text-muted-foreground text-xs">
        {query.trim().length > 0 && !isSearching
          ? `No threads match “${query.trim()}”.`
          : "No threads yet."}
      </p>
    );
  }

  return (
    <ul className="flex flex-col gap-0.5" data-maestro-thread-finder-rows="">
      {rows.map((row) => {
        const threadKey = scopedThreadKey(row.ref);
        const steering = steeringThreadKey === threadKey;
        return (
          <li key={threadKey} className="rounded-lg border border-transparent hover:bg-accent/40">
            <div className="flex items-start gap-2 px-2 py-1.5">
              <span
                aria-label={row.running ? "Running" : "Idle"}
                className={cn(
                  "mt-1.5 size-1.5 shrink-0 rounded-full",
                  row.running ? "bg-primary" : "bg-muted-foreground/40",
                )}
              />
              <div className="min-w-0 flex-1">
                <p className="truncate text-xs text-foreground">{row.title}</p>
                {row.snippet ? (
                  <p className="truncate text-2xs text-muted-foreground">{row.snippet}</p>
                ) : null}
              </div>
              <div className="flex shrink-0 items-center gap-0.5">
                <Button
                  type="button"
                  size="icon-micro"
                  variant="ghost-muted"
                  aria-label={steering ? "Cancel steer" : `Steer ${row.title}`}
                  onClick={() => (steering ? onCancelSteer() : onStartSteer(row.ref))}
                >
                  <CornerDownRightIcon />
                </Button>
                <Button
                  type="button"
                  size="icon-micro"
                  variant="ghost-muted"
                  aria-label={`Open ${row.title}`}
                  onClick={() => onOpen(row.ref)}
                >
                  <ArrowUpRightIcon />
                </Button>
              </div>
            </div>
            {steering ? (
              <form
                className="flex items-end gap-1.5 px-2 pb-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  const message = new FormData(event.currentTarget).get("message");
                  if (typeof message !== "string" || message.trim().length === 0) return;
                  onSteer(row, message);
                }}
              >
                <Input
                  name="message"
                  aria-label={`Message for ${row.title}`}
                  placeholder="Steer it: what should change?"
                  autoFocus
                  className="h-7"
                  data-maestro-steer-input=""
                />
                <Button type="submit" size="xs" variant="secondary">
                  Send
                </Button>
              </form>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
});

/**
 * Find a thread, or hand Maestro a steering instruction for one. Both actions
 * stay on the user's side of the fence: opening navigates, steering composes a
 * message into Maestro's own conversation so Maestro does the talking.
 */
export function MaestroThreadFinder({
  open,
  environmentId,
  excludeThreadRef,
  onOpenChange,
  onCompose,
}: {
  readonly open: boolean;
  readonly environmentId: EnvironmentId;
  readonly excludeThreadRef: ScopedThreadRef | null;
  readonly onOpenChange: (open: boolean) => void;
  readonly onCompose: (message: string) => void;
}) {
  const navigate = useNavigate();
  const shells = useThreadShells().filter((shell) => shell.projectId !== MAESTRO_PROJECT_ID);
  const [query, setQuery] = useState("");
  const [steeringThreadKey, setSteeringThreadKey] = useState<string | null>(null);

  const environmentIds = useMemo(() => [environmentId], [environmentId]);
  const { matches, isPending } = useThreadSearch(environmentIds, query);

  const runningThreadKeys = useMemo(
    () =>
      new Set(
        shells
          .filter((shell) => shell.latestTurn?.state === "running")
          .map((shell) =>
            scopedThreadKey({ environmentId: shell.environmentId, threadId: shell.id }),
          ),
      ),
    [shells],
  );
  const source = useMemo(
    () =>
      shells.map((shell) => ({
        environmentId: shell.environmentId,
        threadId: shell.id,
        title: shell.title,
        updatedAt: shell.updatedAt,
      })),
    [shells],
  );
  const rows = useMemo(
    () =>
      buildMaestroThreadFinderRows({
        source,
        matches,
        runningThreadKeys,
        excludeThreadKey: excludeThreadRef === null ? null : scopedThreadKey(excludeThreadRef),
        limit: 40,
      }),
    [excludeThreadRef, matches, runningThreadKeys, source],
  );

  const openThread = (ref: ScopedThreadRef) => {
    onOpenChange(false);
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(ref),
    });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-xl" showCloseButton>
        <DialogHeader>
          <DialogTitle>Find a thread</DialogTitle>
        </DialogHeader>
        <div className="px-6 pb-2">
          <Input
            value={query}
            onChange={(event) => setQuery(event.currentTarget.value)}
            placeholder="Search threads on this machine"
            aria-label="Search threads"
            autoFocus
            data-maestro-finder-search=""
          />
        </div>
        <DialogPanel className="max-h-96">
          <MaestroThreadFinderRows
            rows={rows}
            isSearching={isPending}
            query={query}
            steeringThreadKey={steeringThreadKey}
            onOpen={openThread}
            onStartSteer={(ref) => setSteeringThreadKey(scopedThreadKey(ref))}
            onCancelSteer={() => setSteeringThreadKey(null)}
            onSteer={(row, message) => {
              onCompose(
                composeMaestroSteerMessage({
                  threadId: row.ref.threadId as ThreadId,
                  title: row.title,
                  message,
                }),
              );
              setSteeringThreadKey(null);
              onOpenChange(false);
            }}
          />
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
