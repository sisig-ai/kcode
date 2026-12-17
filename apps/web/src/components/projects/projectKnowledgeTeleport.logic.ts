import { foldSearchText } from "@kcode/shared/path";
import type {
  ProjectKnowledgeErrorCode,
  ProjectKnowledgeImportMode,
  ProjectKnowledgeSnapshot,
} from "@kcode/contracts";
import { msg } from "gt-react";

import { m, type MessageResolver } from "../../i18n/messages";

export interface ProjectKnowledgeSnapshotCounts {
  readonly memories: number;
  readonly artifacts: number;
  readonly wikiPages: number;
}

export type ParsedProjectKnowledgeSnapshot =
  | { readonly ok: true; readonly snapshot: ProjectKnowledgeSnapshot }
  | { readonly ok: false; readonly reason: "invalid-json" | "not-snapshot" };

function snapshotSlug(title: string): string {
  const slug = foldSearchText(title)
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 80)
    .replace(/-+$/gu, "");
  return slug.length > 0 ? slug : "project";
}

function formatSnapshotFileDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function projectKnowledgeSnapshotFilename(title: string, date: Date): string {
  return `${snapshotSlug(title)}-knowledge-${formatSnapshotFileDate(date)}.json`;
}

export function serializeProjectKnowledgeSnapshot(snapshot: ProjectKnowledgeSnapshot): string {
  return JSON.stringify(snapshot, null, 2);
}

export function snapshotTableCounts(
  snapshot: ProjectKnowledgeSnapshot,
): ProjectKnowledgeSnapshotCounts {
  return {
    memories: snapshot.tables["project_memories"]?.length ?? 0,
    artifacts: snapshot.tables["project_artifacts"]?.length ?? 0,
    wikiPages: snapshot.tables["project_wiki_pages"]?.length ?? 0,
  };
}

export function parseProjectKnowledgeSnapshotText(text: string): ParsedProjectKnowledgeSnapshot {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, reason: "invalid-json" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, reason: "not-snapshot" };
  }
  if ((parsed as Record<string, unknown>).kind !== "project-knowledge") {
    return { ok: false, reason: "not-snapshot" };
  }
  return { ok: true, snapshot: parsed as ProjectKnowledgeSnapshot };
}

export function isProjectKnowledgeTargetEmpty(counts: ProjectKnowledgeSnapshotCounts): boolean {
  return counts.memories === 0 && counts.artifacts === 0 && counts.wikiPages === 0;
}

const MAX_PROJECT_KNOWLEDGE_SNAPSHOT_FILE_BYTES = 64 * 1024 * 1024;

export function isProjectKnowledgeSnapshotFileTooLarge(size: number): boolean {
  return size > MAX_PROJECT_KNOWLEDGE_SNAPSHOT_FILE_BYTES;
}

export function defaultProjectKnowledgeImportMode(
  current: ProjectKnowledgeSnapshotCounts,
): ProjectKnowledgeImportMode {
  return isProjectKnowledgeTargetEmpty(current) ? "replace" : "merge";
}

function snapshotError(error: unknown): {
  readonly code: ProjectKnowledgeErrorCode | null;
  readonly message: string | null;
} {
  if (typeof error !== "object" || error === null) {
    return { code: null, message: typeof error === "string" ? error : null };
  }
  const record = error as Record<string, unknown>;
  const code = record.code;
  const message = record.message;
  return {
    code:
      code === "not-found" ||
      code === "malformed-snapshot" ||
      code === "digest-mismatch" ||
      code === "wiki-run-in-progress" ||
      code === "cap-exceeded"
        ? code
        : null,
    message: typeof message === "string" && message.trim().length > 0 ? message : null,
  };
}

export function inspectProjectKnowledgeSnapshotErrorMessage(
  error: unknown,
  resolve: MessageResolver = m,
): string {
  const { code, message } = snapshotError(error);
  switch (code) {
    case "digest-mismatch":
      return resolve(msg("This file is damaged or was edited. Its checksum does not match."));
    case "malformed-snapshot":
      return resolve(msg("This file is not a valid project knowledge snapshot."));
    case "not-found":
      return resolve(msg("This project no longer exists on its machine."));
    default:
      return message ?? resolve(msg("I couldn't inspect this snapshot."));
  }
}

export function importProjectKnowledgeSnapshotErrorMessage(
  error: unknown,
  resolve: MessageResolver = m,
): string {
  const { code, message } = snapshotError(error);
  switch (code) {
    case "digest-mismatch":
      return resolve(msg("This file is damaged or was edited. Its checksum does not match."));
    case "malformed-snapshot":
      return resolve(msg("This file is not a valid project knowledge snapshot."));
    case "wiki-run-in-progress":
      return resolve(
        msg("A wiki run is in progress for this project. Wait for it to finish, then try again."),
      );
    case "cap-exceeded":
      return resolve(
        msg("Merging this snapshot would exceed the limit of 200 memory entries or 100 Artifacts."),
      );
    case "not-found":
      return resolve(msg("This project no longer exists on its machine."));
    default:
      return message ?? resolve(msg("I couldn't import this snapshot."));
  }
}
