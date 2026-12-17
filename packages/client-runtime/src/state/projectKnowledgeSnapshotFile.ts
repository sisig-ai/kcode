import { foldSearchText } from "@kcode/shared/path";
import {
  ProjectKnowledgeErrorCode,
  type ProjectKnowledgeImportMode,
  type ProjectKnowledgeSnapshot,
} from "@kcode/contracts";

interface SnapshotCounts {
  readonly memories: number;
  readonly artifacts: number;
  readonly wikiPages: number;
}

interface SnapshotMergeCounts {
  readonly memories: number;
  readonly artifacts: number;
}

type ParsedProjectKnowledgeSnapshot =
  | { readonly ok: true; readonly snapshot: ProjectKnowledgeSnapshot }
  | { readonly ok: false; readonly reason: "invalid-json" | "not-snapshot" };

const MAX_PROJECT_KNOWLEDGE_SNAPSHOT_FILE_BYTES = 64 * 1024 * 1024;
const SNAPSHOT_ERROR_CODES: ReadonlySet<string> = new Set(ProjectKnowledgeErrorCode.literals);

function snapshotSlug(title: string): string {
  const slug = foldSearchText(title)
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 80)
    .replace(/-+$/gu, "");
  return slug.length > 0 ? slug : "project";
}

function snapshotFileDate(date: string | Date): string {
  if (date instanceof Date) {
    return Number.isNaN(date.getTime()) ? "0000-00-00" : date.toISOString().slice(0, 10);
  }
  const trimmed = date.trim();
  const iso = /^\d{4}-\d{2}-\d{2}/.exec(trimmed);
  if (iso !== null) return iso[0];
  // oxlint-disable-next-line effecttsgo/global-date -- Parses a caller-supplied ISO string for a file name; reads no clock.
  const parsed = new Date(trimmed);
  return Number.isNaN(parsed.getTime()) ? "0000-00-00" : parsed.toISOString().slice(0, 10);
}

export function projectKnowledgeSnapshotFileName(title: string, date: string | Date): string {
  return `${snapshotSlug(title)}-knowledge-${snapshotFileDate(date)}.json`;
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

export function projectKnowledgeSnapshotFileTooLarge(sizeBytes: number): boolean {
  return sizeBytes > MAX_PROJECT_KNOWLEDGE_SNAPSHOT_FILE_BYTES;
}

export function projectKnowledgeTargetIsEmpty(counts: SnapshotCounts): boolean {
  return counts.memories === 0 && counts.artifacts === 0 && counts.wikiPages === 0;
}

export function defaultProjectKnowledgeImportMode(
  current: SnapshotCounts,
): ProjectKnowledgeImportMode {
  return projectKnowledgeTargetIsEmpty(current) ? "replace" : "merge";
}

export function projectKnowledgeMergeAddsNothing(mergeCounts: SnapshotMergeCounts): boolean {
  return mergeCounts.memories === 0 && mergeCounts.artifacts === 0;
}

export function projectKnowledgeErrorCode(error: unknown): ProjectKnowledgeErrorCode | null {
  if (typeof error !== "object" || error === null || !("code" in error)) return null;
  const code = (error as { readonly code?: unknown }).code;
  return typeof code === "string" && SNAPSHOT_ERROR_CODES.has(code)
    ? (code as ProjectKnowledgeErrorCode)
    : null;
}

export function snapshotTableCounts(snapshot: ProjectKnowledgeSnapshot): SnapshotCounts {
  return {
    memories: snapshot.tables["project_memories"]?.length ?? 0,
    artifacts: snapshot.tables["project_artifacts"]?.length ?? 0,
    wikiPages: snapshot.tables["project_wiki_pages"]?.length ?? 0,
  };
}
