import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@kcode/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@kcode/client-runtime/state/runtime";
import type {
  EnvironmentId,
  MaestroMemoryKind,
  ProjectId,
  ProjectMemoryEntry,
  ProjectMemoryOrigin,
} from "@kcode/contracts";
import { T, msg, useGT, useMessages, type Msg } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { cn } from "../../lib/cn";
import { relativeTime } from "../../lib/time";
import {
  projectKnowledgeCommands,
  projectKnowledgeQueries,
  useProjectKnowledgeSummary,
} from "../../state/projectKnowledge";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { MemoryEditorSheet } from "./MemoryEditorSheet";

const MEMORY_KIND_LABELS: Record<MaestroMemoryKind, string | Msg> = {
  preference: msg("Preference"),
  project: msg({ context: "memory kind, shared across the project" })`Project`,
  thread: msg({ context: "noun, a conversation thread" })`Thread`,
  fact: msg("Fact"),
};

const MEMORY_ORIGIN_LABELS: Record<ProjectMemoryOrigin, string | Msg> = {
  owner: msg("You"),
  coordinator: msg("Maestro"),
  member: msg({ context: "noun, a conversation thread" })`Thread`,
};

const PROPOSAL_KEY_SUFFIX = "-proposal";

export function ProjectMemoriesTab(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, projectId } = props;
  const summary = useProjectKnowledgeSummary(environmentId, projectId);
  const query = useEnvironmentQuery(
    projectKnowledgeQueries.listMemories({ environmentId, input: { projectId } }),
  );
  const forgetMemory = useAtomCommand(projectKnowledgeCommands.forgetProjectMemory, {
    reportFailure: false,
  });
  const undoMemory = useAtomCommand(projectKnowledgeCommands.undoProjectMemory, {
    reportFailure: false,
  });
  const canWrite = useAtomValue(
    projectKnowledgeCommands.writeProjectMemory.permissionAtom(environmentId),
  );
  const canForget = useAtomValue(
    projectKnowledgeCommands.forgetProjectMemory.permissionAtom(environmentId),
  );
  const canUndo = useAtomValue(
    projectKnowledgeCommands.undoProjectMemory.permissionAtom(environmentId),
  );
  const [editing, setEditing] = useState<ProjectMemoryEntry | "new" | null>(null);
  const lastRevision = useRef(summary.revision);
  const { refresh } = query;

  // oxlint-disable-next-line kcode/no-unreasoned-state-sync -- re-reads memories when the project knowledge subscription reports a change
  useEffect(() => {
    if (lastRevision.current === summary.revision) return;
    lastRevision.current = summary.revision;
    refresh();
  }, [refresh, summary.revision]);

  const forget = async (key: string) => {
    const result = await forgetMemory({ environmentId, input: { projectId, key } });
    if (result._tag === "Success") {
      refresh();
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    Dialog.alert(
      gt`Couldn't forget that memory.`,
      thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again in a moment.`,
    );
  };

  const confirmForget = (key: string) =>
    Dialog.confirm({
      title: gt`Forget this memory?`,
      message: gt`Every thread in this project stops seeing "${{ key }}".`,
      confirmText: gt`Forget`,
      destructive: true,
      onConfirm: () => void forget(key),
    });

  const undo = async (key: string) => {
    const result = await undoMemory({ environmentId, input: { projectId, key } });
    if (result._tag === "Success") {
      refresh();
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    Dialog.alert(
      gt`Couldn't undo that change.`,
      thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again in a moment.`,
    );
  };

  if (query.data === null && query.isPending) {
    return (
      <View className="px-4 py-6">
        <Text className="text-sm text-foreground-muted">
          <T>Loading</T>
        </Text>
      </View>
    );
  }

  if (query.data === null && query.error !== null) {
    return (
      <View className="gap-3 px-4 py-6">
        <Text className="text-sm text-foreground-muted">
          <T>I couldn't load this project's memories.</T>
        </Text>
        <Button label={gt`Reload`} tone="secondary" size="compact" onPress={query.refresh} />
      </View>
    );
  }

  const entries = query.data?.entries ?? [];

  return (
    <>
      <ScreenScrollView contentContainerClassName="px-4 pt-3 pb-6">
        {canWrite ? (
          <View className="flex-row justify-end pb-2">
            <Button
              label={gt`New memory`}
              tone="secondary"
              size="compact"
              onPress={() => setEditing("new")}
            />
          </View>
        ) : null}
        <Text className="px-1 pb-3 text-xs text-foreground-muted">
          <T>
            Entries you wrote are protected. A thread's change to one arrives as a proposal with a
            key ending in -proposal. Accept it by editing your entry, or dismiss it by forgetting
            the proposal.
          </T>
        </Text>
        {entries.length === 0 ? (
          <Text className="px-1 text-sm text-foreground-muted">
            <T>No memories yet. Threads in this project share decisions and facts here.</T>
          </Text>
        ) : (
          <View className="overflow-hidden rounded-2xl bg-grouped-card">
            {entries.map((entry, index) => {
              const proposal = entry.key.endsWith(PROPOSAL_KEY_SUFFIX);
              const origin =
                entry.origin ?? (entry.kind === "preference" ? "owner" : "coordinator");
              const showUndo = canUndo && (entry.versions ?? 0) > 0;
              const hasActions = canWrite || showUndo || canForget;
              return (
                <View key={entry.key}>
                  <View className="gap-1 px-4 py-3">
                    <View className="flex-row flex-wrap items-center gap-1.5">
                      <Text className="shrink text-sm text-foreground" numberOfLines={1}>
                        {entry.key}
                      </Text>
                      <Text className="shrink-0 text-xs text-foreground-muted">
                        {m(MEMORY_KIND_LABELS[entry.kind])}
                      </Text>
                      <Text className="shrink-0 text-xs text-foreground-muted">
                        {m(MEMORY_ORIGIN_LABELS[origin])}
                      </Text>
                      {proposal ? (
                        <Text className="shrink-0 text-xs text-warning-foreground">
                          <T>Proposal</T>
                        </Text>
                      ) : null}
                    </View>
                    <Text className="text-sm text-foreground-muted">{entry.text}</Text>
                    <Text className="text-xs text-foreground-muted">
                      {relativeTime(entry.updatedAt, undefined, m)}
                    </Text>
                    {hasActions ? (
                      <View className="flex-row flex-wrap justify-end gap-3 pt-0.5">
                        {showUndo ? (
                          <MemoryAction label={msg("Undo")} onPress={() => void undo(entry.key)} />
                        ) : null}
                        {canWrite ? (
                          <MemoryAction label={msg("Edit")} onPress={() => setEditing(entry)} />
                        ) : null}
                        {canForget ? (
                          <MemoryAction
                            label={msg("Forget")}
                            destructive
                            onPress={() => confirmForget(entry.key)}
                          />
                        ) : null}
                      </View>
                    ) : null}
                  </View>
                  {index < entries.length - 1 ? (
                    <View className="ml-4 h-px bg-border-subtle" />
                  ) : null}
                </View>
              );
            })}
          </View>
        )}
      </ScreenScrollView>
      {editing === null ? null : (
        <MemoryEditorSheet
          environmentId={environmentId}
          projectId={projectId}
          entry={editing === "new" ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            refresh();
          }}
        />
      )}
    </>
  );
}

function MemoryAction(props: {
  readonly label: string;
  readonly destructive?: boolean;
  readonly onPress: () => void;
}) {
  const m = useMessages();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={m(props.label)}
      hitSlop={8}
      className="px-1 py-1 active:opacity-60"
      onPress={props.onPress}
    >
      <Text className={cn("text-sm", props.destructive ? "text-destructive" : "text-primary-text")}>
        {m(props.label)}
      </Text>
    </Pressable>
  );
}
